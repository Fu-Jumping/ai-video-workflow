// E7 生成任务测试（任务层直测）—— 模拟生成全链可磁盘断言：
// 授权 → 任务建立 → 五阶段逐步点亮 → 下载落 outputs/ → CLI 合同素材记录（版本递增/旧版不覆盖/
// 提示词-参数-结果对应关系）→ 待审核标记（四态 waiting）→ 任务记录行序；
// 三铁律：授权必经（端点级另测）、取消两义（提交平台前 cancelled / 已提交 abandoned）、付费失败不自动重试；
// 并行队列互不阻塞；下载中断重启重放标 interrupted（断点续传接缝）；零网络外呼断言。
// 平台经注入点换成受控模拟平台（时延 0 快进 + 钩子闸门），取消/中断成为确定场景。
// 夹具：系统临时目录经 CLI init 生成（与 task-manager.test.ts 同款），不写 examples 与仓库路径。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  deriveCandidateHumanState,
  type HumanReviewState,
} from "cranefilm/lib/media-human-state";
import {
  mediaBatchRecordPath,
  mediaOutputDirectory,
  mediaRecordPath,
  parseMediaBatchRecord,
  parseMediaRecord,
  type MediaIdentity,
} from "cranefilm/lib/media-records";

import { createTaskManager, type TaskManager } from "../src/service/tasks/manager.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import { resumeInterruptedGeneration, type GenerationRequest } from "../src/service/tasks/generation.js";
import { createMockGenerationPlatform, type MockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { readTaskRecords } from "../src/service/tasks/jsonl.js";
import type { TaskRecordLine, TaskView } from "../src/service/tasks/types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

/* ---------------- 通用辅助 ---------------- */

/** 快进时延：全 0（slow 留长窗，供取消与并行测试制造进行中状态）。 */
const FAST_TIMINGS = { queueDelayMs: 0, generateDelayMs: 0, slowGenerateDelayMs: 60_000, paymentFailDelayMs: 0 };

function sha256Of(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${message}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 手动闸门：entered 在钩子进入时点亮；enter() 供钩子点亮；wait() 供钩子挂起；release() 放行。 */
function createGate(): { entered: Promise<void>; enter(): void; wait(): Promise<void>; release(): void } {
  let enterFn!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterFn = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered, enter: () => enterFn(), wait: () => gate, release: () => release() };
}

function keyframeRequest(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    authorized: true,
    authorizedBy: "测试授权人",
    category: "keyframe",
    objectId: "镜头-001",
    purpose: "关键帧-01",
    prompt: "近景：手握门把，门缝的光变宽。",
    scenario: "success",
    aspect: "16:9",
    ...overrides,
  };
}

/** 先调用 prepareGenerationBatch 冻结 authorizationSnapshot，再经授权快照提交（封堵后门后统一入口）。 */
async function submitPreparedGeneration(manager: TaskManager, overrides: Partial<GenerationRequest> = {}) {
  const req = keyframeRequest(overrides);
  const prepared = await manager.prepareGenerationBatch({
    items: [
      {
        objectId: req.objectId,
        category: req.category,
        purpose: req.purpose,
        prompt: req.prompt,
        count: 1,
        scenario: req.scenario,
        ...(req.aspect === undefined ? {} : { aspect: req.aspect }),
        ...(req.duration === undefined ? {} : { duration: req.duration }),
        ...(req.model === undefined ? {} : { model: req.model }),
      },
    ],
  });
  if (!prepared.ok) {
    return { ok: false as const, error: prepared.error };
  }
  return manager.triggerGeneration({ ...req, authorizationSnapshot: prepared.data });
}

/** 轮询任务视图到终态。 */
async function waitFinished(manager: TaskManager, id: string): Promise<TaskView> {
  await waitFor(() => manager.getTask(id)?.state === "finished", `任务 ${id} 到终态`);
  return manager.getTask(id)!;
}

/** 断言一个已完结任务的全部阶段快照。 */
function stageStatuses(task: TaskView): (string | undefined)[] {
  return task.stages.map((stage) => stage.status);
}

/* ---------------- 夹具（三套：全链 / 取消两义 / 其余） ---------------- */

const fixtures: HealthCheckFixture[] = [];

async function makeFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`e7-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

afterAll(() => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

/* ---------------- 生成全链 ---------------- */

describe("生成全链：授权 → 五阶段 → 下载 → 素材记录 → 待审核 → 行序", () => {
  let projectRoot = "";
  let manager: TaskManager;

  beforeAll(async () => {
    projectRoot = await makeFixture("full-chain");
    manager = await createTaskManager({
      projectRoot,
      generationPlatform: createMockGenerationPlatform({ timings: FAST_TIMINGS }),
      generationPollIntervalMs: 10,
    });
  }, 60000);

  it("首次生成：v001 落 outputs/，素材记录含对应关系，四态 waiting（待审核），任务行序正确", async () => {
    const identity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    // 无冻结快照直调后门必须拦截
    const rejected = await manager.triggerGeneration(keyframeRequest());
    expect(rejected).toMatchObject({ ok: false, error: { code: "generate-snapshot-required" } });

    const submitted = await submitPreparedGeneration(manager);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const taskId = submitted.data.id;

    // 排队视图：类型 / 授权人留痕 / 五阶段全 pending。
    expect(submitted.data.type).toBe("generation");
    expect(submitted.data.authorizedBy).toBe("测试授权人");
    expect(submitted.data.stages.map((stage) => stage.name)).toEqual([
      "authorize",
      "submit-platform",
      "await-platform",
      "download",
      "archive",
    ]);
    expect(submitted.data.stages.every((stage) => stage.status === "pending")).toBe(true);

    const finished = await waitFinished(manager, taskId);
    expect(finished.flags).toEqual([]);
    expect(stageStatuses(finished)).toEqual(["done", "done", "done", "done", "done"]);
    expect(finished.result?.ok).toBe(true);
    const summary = (finished.result as { ok: true; data: { version: number; candidate: number; fileName: string; relativePath: string; humanState: HumanReviewState; platform: string; platformTaskId: string } }).data;
    expect(summary.version).toBe(1);
    expect(summary.candidate).toBe(1);
    expect(summary.humanState).toBe("waiting");
    expect(summary.platform).toBe("mock");
    expect(summary.platformTaskId).toMatch(/^mock-gen-/u);
    expect(summary.relativePath).toBe("04_关键帧生成/场-001/镜头组-001/镜头-001/镜头-001_关键帧-01_v001_c01.png");

    // 磁盘断言 1：就近目录 04_关键帧生成/<场>/<组>/<镜>/ 有合法 PNG 二进制媒体文件，sha256 与素材记录一致。
    const recordPath = path.join(projectRoot, mediaRecordPath(identity));
    expect(existsSync(recordPath)).toBe(true);
    const record = parseMediaRecord(readFileSync(recordPath, "utf8"));
    expect(record).toBeDefined();
    expect(record?.identity.mediaDir).toBe("04_关键帧生成/场-001/镜头组-001/镜头-001");
    const outputRel = `${mediaOutputDirectory(record!.identity)}/${summary.fileName}`;
    const outputPath = path.join(projectRoot, outputRel);
    expect(outputRel).toBe("04_关键帧生成/场-001/镜头组-001/镜头-001/镜头-001_关键帧-01_v001_c01.png");
    expect(existsSync(outputPath)).toBe(true);
    const fileBytes = readFileSync(outputPath);
    expect(fileBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);

    // 磁盘断言 2：素材记录（CLI 合同）——候选字段、指纹、任务对应、待审核。
    const candidate = record?.candidates.at(-1);
    expect(candidate).toMatchObject({
      version: 1,
      candidate: 1,
      fileName: "镜头-001_关键帧-01_v001_c01.png",
      platformStatus: "completed",
      downloadStatus: "downloaded",
      reviewStatus: "unreviewed",
      selected: true,
      taskId,
    });
    expect(candidate?.bytes).toBeGreaterThan(0);
    expect(candidate?.sha256).toBe(sha256Of(fileBytes));
    expect(record?.currentSelection).toBe("镜头-001_关键帧-01_v001_c01.png");
    // 待审核标记（媒体四态 waiting 语义）：未审 + 已选用 + 已下载 + 文件在场。
    expect(deriveCandidateHumanState({ candidate: candidate!, currentSha256: sha256Of(fileBytes) })).toBe("waiting");

    // 磁盘断言 3：生成批次记录固定提示词/参数与结果对应关系（提示词在正文围栏里，经原文断言）。
    const batchPath = path.join(projectRoot, mediaBatchRecordPath(identity, 1));
    expect(existsSync(batchPath)).toBe(true);
    const batchText = readFileSync(batchPath, "utf8");
    expect(batchText).toContain("近景：手握门把，门缝的光变宽。");
    const batch = parseMediaBatchRecord(batchText);
    expect(batch).toBeDefined();
    expect(batch).toMatchObject({
      version: 1,
      mode: "generate",
      platform: "mock",
      taskId,
      aspect: "16:9",
      actualCount: 1,
      candidates: [{ candidate: 1, fileName: "镜头-001_关键帧-01_v001_c01.png", complete: true }],
    });

    // 磁盘断言 4：任务记录行序 —— 首行 queued（含 authorizedBy）、中间全 running、末行 finished；
    // 五阶段逐一进入 running（点亮），末行全 done；authorizedBy 全行携带。
    const { lines } = await readTaskRecords(projectRoot);
    const own: TaskRecordLine[] = lines.filter((line) => line.id === taskId);
    expect(own.length).toBeGreaterThanOrEqual(7);
    expect(own[0]?.state).toBe("queued");
    expect(own[0]?.authorizedBy).toBe("测试授权人");
    expect(own.at(-1)?.state).toBe("finished");
    expect(own.at(-1)?.result?.ok).toBe(true);
    expect(own.every((line) => line.type === "generation" && line.authorizedBy === "测试授权人")).toBe(true);
    expect(own.slice(1, -1).every((line) => line.state === "running")).toBe(true);
    for (let index = 0; index < 5; index += 1) {
      expect(own.some((line) => line.stages?.[index]?.status === "running")).toBe(true);
    }
    expect(own.at(-1)?.stages?.map((stage) => stage.status)).toEqual(["done", "done", "done", "done", "done"]);
  });

  it("再次生成同身份：版本递增到 v002，旧版文件不被覆盖，旧候选退出选用、新版待审核", async () => {
    const identity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const submitted = await submitPreparedGeneration(manager, { prompt: "近景变体：光带拉长。" });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const finished = await waitFinished(manager, submitted.data.id);
    expect(finished.result?.ok).toBe(true);
    const summary = (finished.result as { ok: true; data: { version: number } }).data;
    expect(summary.version).toBe(2);

    // 素材记录两个候选：v1 退出选用，v2 当前选用且待审核。
    const record = parseMediaRecord(readFileSync(path.join(projectRoot, mediaRecordPath(identity)), "utf8"));
    expect(record?.identity.mediaDir).toBe("04_关键帧生成/场-001/镜头组-001/镜头-001");

    // 旧版文件仍在（不覆盖），新版落 v002。
    const oldFile = path.join(projectRoot, mediaOutputDirectory(record!.identity), "镜头-001_关键帧-01_v001_c01.png");
    const newFile = path.join(projectRoot, mediaOutputDirectory(record!.identity), "镜头-001_关键帧-01_v002_c01.png");
    expect(existsSync(oldFile)).toBe(true);
    expect(existsSync(newFile)).toBe(true);
    expect(record?.candidates.map((item) => item.version)).toEqual([1, 2]);
    const first = record?.candidates[0];
    const second = record?.candidates[1];
    expect(first?.selected).toBe(false);
    expect(second?.selected).toBe(true);
    expect(record?.currentSelection).toBe("镜头-001_关键帧-01_v002_c01.png");
    expect(second?.reviewStatus).toBe("unreviewed");
    expect(deriveCandidateHumanState({ candidate: second!, currentSha256: second?.sha256 })).toBe("waiting");

    // 批次记录两轮各自固定提示词（提示词在正文围栏里，经原文断言）。
    expect(existsSync(path.join(projectRoot, mediaBatchRecordPath(identity, 2)))).toBe(true);
    const batch2Text = readFileSync(path.join(projectRoot, mediaBatchRecordPath(identity, 2)), "utf8");
    expect(batch2Text).toContain("近景变体：光带拉长。");
  });
});

/* ---------------- 取消两义 ---------------- */

describe("取消两义：提交平台前撤队（cancelled）与已提交放弃跟踪（abandoned）", () => {
  let projectRoot = "";
  let manager: TaskManager;
  let platform: ReturnType<typeof createMockGenerationPlatform>;

  beforeAll(async () => {
    projectRoot = await makeFixture("cancel");
    platform = createMockGenerationPlatform({ timings: FAST_TIMINGS });
    manager = await createTaskManager({ projectRoot, generationPlatform: platform, generationPollIntervalMs: 10 });
  }, 60000);

  it("提交平台前取消：平台未受理，终态 cancelled，零素材落盘", async () => {
    // 带闸门的平台：提交钩子挂起，制造确定性的「提交平台前」取消窗口。
    const gate = createGate();
    const gatedPlatform = createMockGenerationPlatform({
      timings: FAST_TIMINGS,
      hooks: { onBeforeSubmit: async () => { gate.enter(); await gate.wait(); } },
    });
    const localManager = await createTaskManager({ projectRoot, generationPlatform: gatedPlatform, generationPollIntervalMs: 10 });
    const identity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };

    const submitted = await submitPreparedGeneration(localManager);
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    // 等待 runner 走进提交钩子内（提交平台阶段 running、尚未受理）。
    await waitFor(
      () => localManager.getTask(submitted.data.id)?.stages.some((stage) => stage.name === "submit-platform" && stage.status === "running") === true,
      "进入提交平台阶段",
    );
    await gate.entered;
    const cancelled = await localManager.cancelTask(submitted.data.id);
    expect(cancelled.ok).toBe(true);
    gate.release();
    await localManager.whenSettled();

    const task = localManager.getTask(submitted.data.id)!;
    expect(task.state).toBe("finished");
    expect(task.flags).toEqual(["cancelled"]);
    expect(task.result).toMatchObject({ ok: false, error: { code: "task-cancelled" } });

    // 平台未受理（零平台任务）、零素材落盘（outputs 叶目录 / 素材记录 / 生成批次都不存在；
    // outputs/ 顶层目录由 CLI init 预建，不能作为断言对象）。
    expect(gatedPlatform.listJobs()).toEqual([]);
    expect(existsSync(path.join(projectRoot, mediaOutputDirectory(identity)))).toBe(false);
    expect(existsSync(path.join(projectRoot, mediaRecordPath(identity)))).toBe(false);
    expect(existsSync(path.join(projectRoot, mediaBatchRecordPath(identity, 1)))).toBe(false);
  });

  it("已提交平台后取消：终态 abandoned（放弃跟踪），批次占用编号但无素材，平台任务仍在", async () => {
    const identity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const submitted = await submitPreparedGeneration(manager, { scenario: "slow" });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    // 等到「等平台」阶段 running = 平台已受理（提交阶段 done）。
    await waitFor(
      () =>
        manager.getTask(submitted.data.id)?.stages.some((stage) => stage.name === "await-platform" && stage.status === "running") === true,
      "进入等平台阶段",
    );
    const cancelled = await manager.cancelTask(submitted.data.id);
    expect(cancelled.ok).toBe(true);
    await manager.whenSettled();

    const task = manager.getTask(submitted.data.id)!;
    expect(task.state).toBe("finished");
    expect(task.flags).toEqual(["abandoned"]);
    expect(task.result).toMatchObject({ ok: false, error: { code: "generation-abandoned" } });
    expect(task.result?.ok === false && task.result.error.message).toContain("不再轮询与下载");

    // 放弃跟踪语义：平台任务未被撤销（仍在平台侧），本端不下载不归档（outputs 叶目录不存在）。
    expect(platform.listJobs()).toHaveLength(1);
    expect(platform.listJobs()[0]?.status).toBe("generating");
    expect(existsSync(path.join(projectRoot, mediaOutputDirectory(identity)))).toBe(false);
    expect(existsSync(path.join(projectRoot, mediaRecordPath(identity)))).toBe(false);
    // 批次记录已占用 v001（提交时点预占，失败/弃管轮次不回收），无候选。
    const batchPath = path.join(projectRoot, mediaBatchRecordPath(identity, 1));
    expect(existsSync(batchPath)).toBe(true);
    const batch = parseMediaBatchRecord(readFileSync(batchPath, "utf8"));
    expect(batch?.candidates).toEqual([]);
    expect(batch?.actualCount).toBeUndefined();
  });
});

/* ---------------- 付费失败不重试 ---------------- */

describe("付费失败：终态 failed 不自动重试，重新授权后可再发起（编号不回收）", () => {
  let projectRoot = "";
  let manager: TaskManager;

  beforeAll(async () => {
    projectRoot = await makeFixture("payment");
    manager = await createTaskManager({
      projectRoot,
      generationPlatform: createMockGenerationPlatform({ timings: FAST_TIMINGS }),
      generationPollIntervalMs: 10,
    });
  }, 60000);

  it("payment-failed 场景：await-platform 阶段 failed，无重试、无素材；失败原因明确", async () => {
    const identity: MediaIdentity = { category: "scene", objectId: "场-001", purpose: "环境全景" };
    const submitted = await submitPreparedGeneration(manager, {
      category: "scene",
      objectId: "场-001",
      purpose: "环境全景",
      scenario: "payment-failed",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const finished = await waitFinished(manager, submitted.data.id);

    expect(finished.result?.ok).toBe(false);
    const failure = (finished.result as { ok: false; error: { code: string; message: string } }).error;
    expect(failure.code).toBe("generation-payment-failed");
    expect(failure.message).toContain("不自动重试");
    expect(failure.message).toContain("重新授权");
    // 阶段快照：等平台 failed，后续阶段保持 pending（未进入）。
    expect(stageStatuses(finished)).toEqual(["done", "done", "failed", "pending", "pending"]);

    // 失败轮次占用编号（批次 v001 存在、无候选），素材与产物零落盘。
    const batchPath = path.join(projectRoot, mediaBatchRecordPath(identity, 1));
    expect(existsSync(batchPath)).toBe(true);
    expect(parseMediaBatchRecord(readFileSync(batchPath, "utf8"))?.candidates).toEqual([]);
    expect(existsSync(path.join(projectRoot, mediaOutputDirectory(identity)))).toBe(false);
    expect(existsSync(path.join(projectRoot, mediaRecordPath(identity)))).toBe(false);

    // 不自动重试：等待一个明显超过全链时延的窗口后，任务视图不变、仍只有一个生成任务。
    const before = manager.getTask(submitted.data.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(manager.getTask(submitted.data.id)).toEqual(before);
    expect(manager.listTasks().filter((task) => task.type === "generation")).toHaveLength(1);
  });

  it("重新授权再发起：新任务成功，版本顺延 v002（失败轮次不回收）", async () => {
    const identity: MediaIdentity = { category: "scene", objectId: "场-001", purpose: "环境全景" };
    const submitted = await submitPreparedGeneration(manager, {
      category: "scene",
      objectId: "场-001",
      purpose: "环境全景",
      prompt: "环境全景重试。",
      scenario: "success",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const finished = await waitFinished(manager, submitted.data.id);
    expect(finished.result?.ok).toBe(true);
    const summary = (finished.result as { ok: true; data: { version: number; fileName: string } }).data;
    expect(summary.version).toBe(2);
    expect(summary.fileName).toBe("场-001_环境全景_v002_c01.png");
    const record = parseMediaRecord(readFileSync(path.join(projectRoot, mediaRecordPath(identity)), "utf8"));
    expect(record?.candidates.map((item) => item.version)).toEqual([2]);
    expect(record?.candidates[0]?.reviewStatus).toBe("unreviewed");
  });
});

/* ---------------- 并行队列互不阻塞 ---------------- */

describe("并行队列：快慢两个生成任务并行推进，快的不等慢的", () => {
  let projectRoot = "";

  beforeAll(async () => {
    projectRoot = await makeFixture("parallel");
  }, 60000);

  it("慢任务（slow）仍在等平台时，快任务（success）已完成", async () => {
    const slowPollGate = createGate();
    let slowPlatformTaskId: string | null = null;
    let slowSubmittedAt = "";
    let slowReleased = false;
    const innerPlatform = createMockGenerationPlatform({
      timings: { queueDelayMs: 0, generateDelayMs: 0, slowGenerateDelayMs: 0, paymentFailDelayMs: 0 },
    });
    const generationPlatform: MockGenerationPlatform = {
      ...innerPlatform,
      async submit(input, signal) {
        const snapshot = await innerPlatform.submit(input, signal);
        if (input.scenario === "slow") {
          slowPlatformTaskId = snapshot.platformTaskId;
          slowSubmittedAt = snapshot.submittedAt;
        }
        return snapshot;
      },
      async poll(platformTaskId, signal) {
        if (platformTaskId === slowPlatformTaskId && !slowReleased) {
          slowPollGate.enter();
          return {
            platformTaskId,
            status: "generating",
            scenario: "slow",
            submittedAt: slowSubmittedAt,
          };
        }
        return innerPlatform.poll(platformTaskId, signal);
      },
    };
    const manager = await createTaskManager({
      projectRoot,
      generationPlatform,
      generationPollIntervalMs: 10,
      concurrencyPolicy: createConcurrencyPolicy({
        platformLimits: { mock: 4 },
        sampleIntervalMs: 0,
        readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
      }),
    });
    const slow = await submitPreparedGeneration(manager, { scenario: "slow" });
    const fast = await submitPreparedGeneration(manager, {
      category: "character",
      objectId: "角色-001",
      purpose: "造型-01",
      prompt: "主角造型图。",
    });
    expect(slow.ok).toBe(true);
    expect(fast.ok).toBe(true);
    if (!slow.ok || !fast.ok) return;

    try {
      await slowPollGate.entered;
      await waitFinished(manager, fast.data.id);
      // 快任务完结时慢任务仍确定性地停在 await-platform（互不阻塞的铁证）。
      const slowView = manager.getTask(slow.data.id)!;
      expect(slowView.state).toBe("running");
      expect(slowView.stages.some((stage) => stage.name === "await-platform" && stage.status === "running")).toBe(true);
    } finally {
      slowReleased = true;
    }

    await waitFinished(manager, slow.data.id);
    expect(manager.getTask(slow.data.id)?.result?.ok).toBe(true);
  });
});

/* ---------------- 断点续传（下载中断重放） ---------------- */

describe("下载中断：重启重放标 interrupted（断点续传接缝为明确占位）", () => {
  let projectRoot = "";

  beforeAll(async () => {
    projectRoot = await makeFixture("interrupted");
  }, 60000);

  it("下载阶段挂起时重启（新管理器重放）：任务标 interrupted，授权人留痕延续", async () => {
    const gate = createGate();
    const platform = createMockGenerationPlatform({
      timings: FAST_TIMINGS,
      hooks: { onBeforeDownload: async () => { gate.enter(); await gate.wait(); } },
    });
    const managerA = await createTaskManager({ projectRoot, generationPlatform: platform, generationPollIntervalMs: 10 });
    const submitted = await submitPreparedGeneration(managerA, {
      category: "prop",
      objectId: "道具-001",
      purpose: "主道具",
      prompt: "主道具占位生成。",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    // 等下载钩子进入（下载阶段 running）。
    await waitFor(
      () => managerA.getTask(submitted.data.id)?.stages.some((stage) => stage.name === "download" && stage.status === "running") === true,
      "进入下载阶段",
    );

    // 模拟应用重启：同一项目新建管理器重放任务记录。
    const managerB = await createTaskManager({ projectRoot });
    const replayed = managerB.getTask(submitted.data.id)!;
    expect(replayed.state).toBe("finished");
    expect(replayed.flags).toContain("interrupted");
    expect(replayed.authorizedBy).toBe("测试授权人");
    const { lines } = await readTaskRecords(projectRoot);
    const own = lines.filter((line) => line.id === submitted.data.id);
    expect(own.at(-1)?.flags).toContain("interrupted");
    expect(own.at(-1)?.state).toBe("finished");

    // 断点续传接缝：明确占位（resume-not-supported），不假装续传。
    const seam = resumeInterruptedGeneration();
    expect(seam.ok).toBe(false);
    expect(seam.error.code).toBe("resume-not-supported");

    // 收尾：放行旧管理器的下载，旧执行体继续跑完（不影响 B 的中断索引，与体检中断测试同模式）。
    gate.release();
    await managerA.whenSettled();
    expect(managerA.getTask(submitted.data.id)?.result?.ok).toBe(true);
  });
});

/* ---------------- 零网络外呼 ---------------- */

describe("零网络外呼：生成全链不发起任何真实平台调用", () => {
  let projectRoot = "";

  beforeAll(async () => {
    projectRoot = await makeFixture("zero-net");
    const segPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    writeFileSync(segPath, readFileSync(segPath, "utf8").replace("## 二、本段关键帧", "- 分镜时长：5 秒\n\n## 二、本段关键帧"), "utf8");
    const { assembleContentTree } = await import("cranefilm/lib/content-assemble");
    await assembleContentTree(projectRoot, { skipBackup: true });
  }, 60000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("封禁 fetch/http.request/https.request 后全链照常完成，且外呼计数为 0", async () => {
    const outbound: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      outbound.push(`fetch:${String(input)}`);
      throw new Error("零网络断言：生成链路不允许真实外呼");
    });
    const httpRequestSpy = vi.spyOn(http, "request").mockImplementation((...args: unknown[]) => {
      outbound.push(`http.request:${String(args[0])}`);
      throw new Error("零网络断言：生成链路不允许真实外呼");
    });
    const httpsRequestSpy = vi.spyOn(https, "request").mockImplementation((...args: unknown[]) => {
      outbound.push(`https.request:${String(args[0])}`);
      throw new Error("零网络断言：生成链路不允许真实外呼");
    });

    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: createMockGenerationPlatform({ timings: FAST_TIMINGS }),
      generationPollIntervalMs: 10,
    });
    const submitted = await submitPreparedGeneration(manager, {
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "镜头一视频占位生成。",
      duration: "5s",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const finished = await waitFinished(manager, submitted.data.id);
    expect(finished.result?.ok).toBe(true);

    // 视频身份落 05_视频生成/<场>/<组>/<镜>/，文件名不含用途段（CLI mediaFileStem：视频只有对象编号），扩展名 .mp4。
    const identity: MediaIdentity = { category: "video", objectId: "镜头-001", purpose: "视频" };
    const record = parseMediaRecord(readFileSync(path.join(projectRoot, mediaRecordPath(identity)), "utf8"));
    expect(record?.identity.mediaDir).toBe("05_视频生成/场-001/镜头组-001/镜头-001");
    expect(record?.candidates[0]?.fileName).toBe("镜头-001_v001_c01.mp4");
    expect(existsSync(path.join(projectRoot, mediaOutputDirectory(record!.identity), "镜头-001_v001_c01.mp4"))).toBe(true);

    expect(outbound).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(httpRequestSpy).not.toHaveBeenCalled();
    expect(httpsRequestSpy).not.toHaveBeenCalled();
  });
});
