import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { AVW_DIR_NAME, TASKS_JSONL_FILE_NAME } from "../src/service/persist/avw-paths.js";
import { createProjectSession } from "../src/service/project/session.js";
import { handleGenerationRoutes } from "../src/service/routes/generation-routes.js";
import { generateFreeformDraft, previewFreeformOrder } from "../src/service/references/freeform-gen.js";
import { LIBTV_VIDEO_MODELS } from "cranefilm/lib/libtv/model-catalog";
import { importReferenceAsset, findOrphanReferenceFiles, listReferences, readReferenceImageDataUrl } from "../src/service/references/library.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import type { AiAutoGenerateLimits, SettingsRuntime } from "../src/service/settings/types.js";
import {
  continueContinuationBatchGate,
  inspectStep4KeyframeGate,
  manageGenerationTaskGate,
  type AiGateHost,
} from "../src/service/tasks/ai-generation-gate.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import { readTaskRecords } from "../src/service/tasks/jsonl.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockPngBuffer, createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { adoptReferenceAsSetting } from "../src/service/project/setting-media.js";
import { createE8Fixture } from "./helpers/e8-fixture.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const createFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createFetchSpy> | null = null;

beforeEach(() => {
  fetchSpy = createFetchSpy();
});

afterEach(async () => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
  fetchSpy = null;
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const dir of tempDirs.splice(0).reverse()) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix = "avw-b2b-sched-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeAiTestSettings(
  writeMode: "readonly" | "approval" | "direct",
  limits: AiAutoGenerateLimits,
  aiAutoGenerate = true,
): Promise<SettingsRuntime> {
  const base = createSettingsRuntime({ directory: null, env: {} });
  await base.save({ writeMode });
  return {
    ...base,
    aiAutoGenerate: () => (base.writeMode() === "readonly" ? false : aiAutoGenerate),
    aiAutoGenerateLimits: () => limits,
  };
}

describe("B2-B 调度防重、防后门、失败三态与恢复", () => {
  it("彻底封死无冻结 authorizationSnapshot 的直接生图调用与指纹篡改", async () => {
    const root = await makeTempDir();
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({ projectRoot: root, generationPlatform: platform, generationPollIntervalMs: 5 });

    const missing = await manager.triggerGeneration({
      authorized: true,
      authorizedBy: "测试员",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "近景门把手反光",
      scenario: "success",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("generate-snapshot-required");

    const prepared = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "近景门把手反光", count: 1 }],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const tampered = structuredClone(prepared.data);
    tampered.items[0]!.prompt = "篡改后提示词";
    const mismatch = await manager.triggerGeneration({
      authorized: true,
      authorizedBy: "测试员",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "篡改后提示词",
      scenario: "success",
      authorizationSnapshot: tampered,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("snapshot-mismatch");
    expect(platform.metrics?.()?.submitCalls ?? 0).toBe(0);
  });

  it("提前落盘 idempotencyKey；submission-uncertain 先反查原单号严禁重下新单", async () => {
    const root = await makeTempDir();
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({ projectRoot: root, generationPlatform: platform, generationPollIntervalMs: 5 });

    const prepared = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "窗边剪影", count: 1, scenario: "submission-uncertain" }],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const auth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prepared.data });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    await manager.whenSettled();

    const taskId = auth.data.tasks[0]!.id;
    const uncertainTask = manager.getTask(taskId)!;
    expect(uncertainTask.lifecycleState).toBe("submission-uncertain");
    expect(uncertainTask.failureClass).toBe("remote-unknown");
    expect(uncertainTask.idempotencyKey).toMatch(/^avw-idem-/u);

    // 确认在发单前重试会被阻断（必须先 recheck-remote）。
    const blockedRetry = await manager.retryFailedTask(taskId);
    expect(blockedRetry.ok).toBe(false);
    if (!blockedRetry.ok) expect(blockedRetry.error.code).toBe("recheck-required-before-retry");

    // 核查远端：按原 idempotencyKey 查回已受理任务并下载归档，全程 submitCalls 严格为 1！
    const rechecked = await manager.recheckRemoteTask(taskId);
    expect(rechecked.ok).toBe(true);
    if (!rechecked.ok) return;
    expect(rechecked.data.lifecycleState).toBe("succeeded");
    expect(rechecked.data.result?.ok).toBe(true);
    expect(platform.metrics?.()?.submitCalls).toBe(1);
    expect(platform.metrics?.()?.lookupCalls).toBe(1);
  });

  it("local-save-failed 保留 cdnUrl，点击重新保存 0 次 submit 完成本地落盘", async () => {
    const root = await makeTempDir();
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({ projectRoot: root, generationPlatform: platform, generationPollIntervalMs: 5 });

    const prepared = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-002", category: "keyframe", purpose: "关键帧-01", prompt: "雨夜长椅", count: 1, scenario: "local-save-failed" }],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const auth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prepared.data });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    await manager.whenSettled();

    const taskId = auth.data.tasks[0]!.id;
    const failed = manager.getTask(taskId)!;
    expect(failed.failureClass).toBe("local-save-failed");
    expect(failed.cdnUrl).toMatch(/^https:\/\/cdn\.example\.invalid\/mock\//u);

    const redownloaded = await manager.redownloadTask(taskId);
    expect(redownloaded.ok).toBe(true);
    if (!redownloaded.ok) return;
    expect(redownloaded.data.lifecycleState).toBe("succeeded");
    expect(redownloaded.data.result?.ok).toBe(true);
    expect(platform.metrics?.()?.submitCalls).toBe(1);
  });

  it("401 鉴权失效整批停为 paused-for-auth；429/1303 限流退避冷却后恢复成功", async () => {
    const root1 = await makeTempDir();
    const platform1 = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager1 = await createTaskManager({ projectRoot: root1, generationPlatform: platform1, generationPollIntervalMs: 5 });

    const prep401 = await manager1.prepareGenerationBatch({
      items: [
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "图一", count: 1, scenario: "auth-401" },
        { objectId: "镜头-002", category: "keyframe", purpose: "关键帧-01", prompt: "图二", count: 1, scenario: "success" },
      ],
      concurrencyLimit: 1,
    });
    expect(prep401.ok).toBe(true);
    if (!prep401.ok) return;
    const auth401 = await manager1.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prep401.data });
    expect(auth401.ok).toBe(true);
    await manager1.whenSettled();

    const tasks401 = manager1.listTasks();
    expect(tasks401.every((t) => t.lifecycleState === "paused-for-auth")).toBe(true);
    expect(platform1.listJobs()).toHaveLength(0);

    // 1303 限流冷却恢复测试
    const root2 = await makeTempDir();
    const platform2 = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager2 = await createTaskManager({ projectRoot: root2, generationPlatform: platform2, generationPollIntervalMs: 5 });
    const prep1303 = await manager2.prepareGenerationBatch({
      items: [{ objectId: "镜头-003", category: "keyframe", purpose: "关键帧-01", prompt: "限流图", count: 1, scenario: "rate-limit-1303" }],
    });
    expect(prep1303.ok).toBe(true);
    if (!prep1303.ok) return;
    const auth1303 = await manager2.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prep1303.data });
    expect(auth1303.ok).toBe(true);
    await manager2.whenSettled();
    const task1303 = manager2.getTask(auth1303.ok ? auth1303.data.tasks[0]!.id : "");
    expect(task1303).toMatchObject({ state: "finished", result: { ok: true } });
  });

  it("移除同平台 Math.min 互拖，轻量查单通道不被提交队列堵死，且 finally 清除运行占位", async () => {
    const policy = createConcurrencyPolicy({
      platformLimits: { mock: 4 },
      sampleIntervalMs: 0,
      readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.9 }),
    });
    const scheduler = createTaskScheduler({ policy, resampleIntervalMs: 10 });

    const releaseBatchA: Array<() => void> = [];
    const activeBatchB: number[] = [];
    let lightweightRanWhileBlocked = false;

    // 批次 A（userLimit=1）只占 1 个位，绝不能用 Math.min 把批次 B（userLimit=3）也压成 1。
    scheduler.submit(
      "a-1",
      "network-parallel",
      () => new Promise<void>((res) => { releaseBatchA.push(res); }),
      { platformId: "mock", userLimit: 1, batchId: "batch-A" },
    );
    scheduler.submit(
      "b-1",
      "network-parallel",
      () => new Promise<void>((res) => { activeBatchB.push(1); res(); }),
      { platformId: "mock", userLimit: 3, batchId: "batch-B" },
    );
    scheduler.submit(
      "b-2",
      "network-parallel",
      () => new Promise<void>((res) => { activeBatchB.push(2); res(); }),
      { platformId: "mock", userLimit: 3, batchId: "batch-B" },
    );
    // 即使 submit 全部占满或冷却，lightweight-poll 立即独立放行。
    scheduler.notePlatformCooldown("mock", 500);
    scheduler.submit("light-1", "lightweight-poll", async () => {
      lightweightRanWhileBlocked = true;
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(lightweightRanWhileBlocked).toBe(true);
    expect(activeBatchB.length).toBeGreaterThanOrEqual(2);
    releaseBatchA.forEach((fn) => fn());
    scheduler.clearPlatformCooldown("mock");
    await scheduler.whenSettled();
    expect(scheduler.getStats().runningIds).toEqual([]);
  });

  it("tasks.jsonl 坏行跳过与末尾崩溃残片安全截断，不拖垮重启恢复", async () => {
    const root = await makeTempDir();
    const jsonlFile = path.join(root, AVW_DIR_NAME, TASKS_JSONL_FILE_NAME);
    await mkdir(path.dirname(jsonlFile), { recursive: true });
    const validLine = JSON.stringify({
      at: "2026-12-08T10:00:00.000Z",
      id: "task-valid-1",
      type: "health-check",
      state: "finished",
      stages: [],
      result: { ok: true, data: {} },
    });
    // 中间一行坏行 + 末尾未换行半残 JSON 碎片
    await writeFile(jsonlFile, `${validLine}\n{corrupt_middle\n${validLine}\n{"id":"half_crash`, "utf8");

    const pureRead = await readTaskRecords(root);
    expect(pureRead.corruptLineCount).toBe(2);
    expect(pureRead.truncatedTrailing).toBe(false);
    expect(pureRead.lines).toHaveLength(2);
    const beforeRepairText = await readFile(jsonlFile, "utf8");
    expect(beforeRepairText).toContain("half_crash");

    const repaired = await readTaskRecords(root, { truncateTrailingPartial: true });
    expect(repaired.corruptLineCount).toBe(2);
    expect(repaired.truncatedTrailing).toBe(true);
    expect(repaired.lines).toHaveLength(2);
    const afterText = await readFile(jsonlFile, "utf8");
    expect(afterText.endsWith("\n")).toBe(true);
    expect(afterText).not.toContain("half_crash");

    await appendFile(jsonlFile, "", "utf8");
    const manager = await createTaskManager({ projectRoot: root });
    expect(manager.getDiagnostics().tasksCorruptLines).toBe(1);
    expect(manager.getTask("task-valid-1")?.state).toBe("finished");
  });

  it("AI 双对话共享在途配额、队列去重、撤队边界、关键帧门禁与跨重启续做", async () => {
    const fixture = await createE8Fixture("b2b-ai-gate");
    cleanups.push(() => fixture.cleanup());
    // 给第 1 场第 1 镜第 1 段补分镜时长 5 秒，以测试第 5 步视频门禁。
    const segPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const segRaw = await readFile(segPath, "utf8");
    await writeFile(segPath, segRaw.replace("## 二、本段关键帧", "- 分镜时长：5 秒\n\n## 二、本段关键帧"), "utf8");
    const { assembleContentTree } = await import("cranefilm/lib/content-assemble");
    await assembleContentTree(fixture.projectRoot, { skipBackup: true });

    const settings = await makeAiTestSettings("approval", {
      imageMaxItems: 3,
      imageMaxCredits: 500,
      videoMaxItems: 2,
      videoMaxCredits: 3000,
      confirmVideoAlways: true,
    });
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 20, generateDelayMs: 80 } });
    const manager = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 5,
      settings,
    });

    // 1) 对话 A 提交 2 张关键帧（在共享限额 3 项内，直接入队）
    const convA = await manager.submitAiGeneration({
      conversationId: "conv-A",
      items: [
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "第一幕开场", count: 1 },
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-02", prompt: "第一幕特写", count: 1 },
      ],
    });
    expect(convA.ok).toBe(true);
    if (convA.ok) expect(convA.data.mode).toBe("submitted");

    // 2) 队列级去重：对同镜头同模型同提示词重复发起，不入新单
    const dup = await manager.submitAiGeneration({
      conversationId: "conv-B",
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "第一幕开场", count: 1 }],
    });
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.data.mode).toBe("deduplicated");

    // 3) 对话 B 再提 2 张不同关键帧 -> 2 + 2 = 4 > imageMaxItems(3)，必须退回 needs-confirmation！
    const convB = await manager.submitAiGeneration({
      conversationId: "conv-B",
      items: [
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-03", prompt: "远景俯拍", count: 1 },
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-04", prompt: "逆光轮廓", count: 1 },
      ],
    });
    expect(convB.ok).toBe(true);
    if (convB.ok) expect(convB.data.mode).toBe("needs-confirmation");

    // AI 仅允许撤回排队中任务；等已提交完成后再校验撤队拒绝。
    await manager.whenSettled();
    const submittedTaskId = convA.ok && convA.data.mode === "submitted" ? convA.data.tasks[0]!.id : "";
    const badDequeue = await manager.manageGenerationTask({ taskId: submittedTaskId, action: "cancel-queued" });
    expect(badDequeue.ok).toBe(false);

    // 4) 第 4 步关键帧刚生出来仍是 waiting（未审核），直接触发第 5 步生视频默认被拦截！
    const blockedVideo = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "video", purpose: "视频", prompt: "推镜头", duration: "5", modeType: "text2video", count: 1 }],
    });
    expect(blockedVideo.ok).toBe(false);
    if (!blockedVideo.ok) expect(blockedVideo.error.code).toBe("keyframe-review-required");

    // 显式 skipKeyframeGate: true 且 first_last 自动归一为 frames2video
    await mkdir(path.join(fixture.projectRoot, "assets", "library", "references"), { recursive: true });
    const f1 = buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]);
    const f2 = buildValidMockPngBuffer(8, 8, [40, 50, 60, 255]);
    await writeFile(path.join(fixture.projectRoot, "assets", "library", "references", "f1.png"), f1);
    await writeFile(path.join(fixture.projectRoot, "assets", "library", "references", "f2.png"), f2);
    const skippedVideo = await manager.prepareGenerationBatch({
      skipKeyframeGate: true,
      items: [{
        objectId: "镜头-001",
        category: "video",
        purpose: "视频",
        prompt: "推镜头 {{Image 1}} {{Image 2}}",
        duration: "5",
        modeType: "first_last",
        count: 1,
        references: [
          { path: "assets/library/references/f1.png", version: "1", sha256: createHash("sha256").update(f1).digest("hex") },
          { path: "assets/library/references/f2.png", version: "1", sha256: createHash("sha256").update(f2).digest("hex") },
        ],
      }],
    });
    expect(skippedVideo.ok).toBe(true);
    if (skippedVideo.ok) expect(skippedVideo.data.items[0]!.modeType).toBe("frames2video");

    // 5) 走法 2「先做前 2 条」落盘 .cranefilm/batch-continuations.json，重启新建 manager 后依然可「续做 2 条」
    const prepFour = await manager.prepareGenerationBatch({
      items: [
        { objectId: "镜头-002", category: "keyframe", purpose: "关键帧-01", prompt: "批一", count: 1 },
        { objectId: "镜头-002", category: "keyframe", purpose: "关键帧-02", prompt: "批二", count: 1 },
        { objectId: "镜头-002", category: "keyframe", purpose: "关键帧-03", prompt: "批三", count: 1 },
        { objectId: "镜头-002", category: "keyframe", purpose: "关键帧-04", prompt: "批四", count: 1 },
      ],
    });
    expect(prepFour.ok).toBe(true);
    if (!prepFour.ok) return;

    const firstTwo = await manager.executeContinuationPath({
      path: "first-two",
      snapshot: prepFour.data,
      authorized: true,
      authorizedBy: "桌面用户",
    });
    expect(firstTwo.ok).toBe(true);
    if (!firstTwo.ok) return;
    expect(firstTwo.data.tasks).toHaveLength(2);
    expect(firstTwo.data.continuation?.remainingItems).toHaveLength(2);
    await manager.whenSettled();

    // 模拟应用重启：新建 manager2 从磁盘恢复待续做清单！
    const manager2 = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform, generationPollIntervalMs: 5, settings });
    const persistedList = await manager2.listContinuations();
    expect(persistedList).toHaveLength(1);
    const nextTwo = await manager2.continueBatch({ batchId: firstTwo.data.batchId, action: "next-two" });
    expect(nextTwo.ok).toBe(true);
    if (nextTwo.ok) {
      expect(nextTwo.data.tasks).toHaveLength(2);
      expect(nextTwo.data.continuation.status).toBe("completed");
    }
    await manager2.whenSettled();

    // 6) readonly 模式硬拒绝 AI 触发与批量授权
    await settings.save({ writeMode: "readonly" });
    const roRes = await manager2.submitAiGeneration({
      items: [{ objectId: "镜头-002", category: "keyframe", purpose: "关键帧-05", prompt: "只读拒绝", count: 1 }],
    });
    expect(roRes.ok).toBe(false);
    if (!roRes.ok) expect(roRes.error.code).toBe("readonly-mode-forbidden");

    // 顺便覆盖 0 额度自带图直设为定妆（accepted + selected + posix relativePath）
    const pngBytes = buildValidMockPngBuffer(16, 16);
    const adopted = await adoptReferenceAsSetting(fixture.projectRoot, {
      kind: "foundation",
      stableId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
      bytesBase64: pngBytes.toString("base64"),
      fileName: "actor.png",
    });
    expect(adopted.ok).toBe(true);
    if (adopted.ok) {
      expect(adopted.creditsUsed).toBe(0);
      expect(adopted.adoptedRelativePath).not.toContain("\\");
      expect(adopted.brief.candidates.at(-1)?.reviewStatus).toBe("accepted");
    }
  });

  it("手工 batchLimit>50 硬拒绝，而 AI 27×2=54 项可进 first-two 且续做 all-remaining>50 被显式拒截", async () => {
    const fixture = await createE8Fixture("b2b-over50");
    cleanups.push(() => fixture.cleanup());
    const settings = await makeAiTestSettings("approval", {
      imageMaxItems: 12,
      imageMaxCredits: 1000,
      videoMaxItems: 2,
      videoMaxCredits: 3000,
      confirmVideoAlways: false,
    });
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 5,
      settings,
    });

    const overManual = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "越限测试", count: 1 }],
      batchLimit: 60,
    });
    expect(overManual.ok).toBe(false);

    const items27x2 = Array.from({ length: 27 }, (_, idx) => ({
      objectId: "镜头-001",
      category: "keyframe" as const,
      purpose: `关键帧-${idx + 1}`,
      prompt: `分批超五十提示词-${idx + 1}`,
      count: 2,
    }));
    const aiOver = await manager.submitAiGeneration({
      conversationId: "conv-ai-over50",
      items: items27x2,
    });
    expect(aiOver.ok).toBe(true);
    if (!aiOver.ok || aiOver.data.mode !== "needs-confirmation") return;
    expect(aiOver.data.continuationEligible).toBe(true);
    expect(aiOver.data.snapshot.totalCount).toBe(54);

    const firstTwo = await manager.executeContinuationPath({
      path: "first-two",
      snapshot: aiOver.data.snapshot,
      authorized: true,
      authorizedBy: "桌面用户",
    });
    expect(firstTwo.ok).toBe(true);
    if (!firstTwo.ok) return;
    expect(firstTwo.data.tasks).toHaveLength(2);
    expect(firstTwo.data.continuation?.remainingItems).toHaveLength(52);
    await manager.whenSettled();

    const rejectedAllRemaining = await manager.continueBatch({
      batchId: firstTwo.data.batchId,
      action: "all-remaining",
    });
    expect(rejectedAllRemaining.ok).toBe(false);
    if (!rejectedAllRemaining.ok) expect(rejectedAllRemaining.error.code).toBe("batch-limit-exceeded");
  });

  it("两次 redownloadTask 复用 mediaVersion=1、无链 local-save-failed 禁重下新单、clearTaskHistory 不隐藏失联任务", async () => {
    const fixture = await createE8Fixture("b2b-redownload");
    cleanups.push(() => fixture.cleanup());
    const settings = await makeAiTestSettings("approval", {
      imageMaxItems: 12,
      imageMaxCredits: 1000,
      videoMaxItems: 2,
      videoMaxCredits: 3000,
      confirmVideoAlways: false,
    });
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 5,
      settings,
    });

    const prep = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "补下载版本锁定", count: 1, scenario: "local-save-failed" }],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "桌面用户", snapshot: prep.data });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    await manager.whenSettled();

    const lsfTaskId = auth.data.tasks[0]!.id;
    expect(manager.getTask(lsfTaskId)?.failureClass).toBe("local-save-failed");

    const dl1 = await manager.redownloadTask(lsfTaskId);
    expect(dl1.ok).toBe(true);
    if (!dl1.ok) return;
    expect(dl1.data.lifecycleState).toBe("succeeded");
    expect(dl1.data.failureClass).toBeUndefined();
    expect(dl1.data.checkpoint?.mediaVersion).toBe(1);

    const dl2 = await manager.redownloadTask(lsfTaskId);
    expect(dl2.ok).toBe(true);
    if (!dl2.ok) return;
    expect(dl2.data.checkpoint?.mediaVersion).toBe(1);
    expect(platform.metrics?.()?.submitCalls).toBe(1);

    // 无直链的 local-save-failed 任务即使调用 retryFailedTask 也绝不能重下新单扣费。
    const syntheticId = "task-lsf-missing-url";
    const syntheticLine = {
      at: new Date().toISOString(),
      id: syntheticId,
      type: "generation",
      state: "finished",
      lifecycleState: "failed",
      failureClass: "local-save-failed",
      idempotencyKey: "avw-idem-missing-url",
      platformReceipt: { platformId: "mock", platformTaskId: "mock-missing-url", submittedAt: new Date().toISOString() },
      generation: {
        batchId: "batch-missing-url",
        itemIndex: 0,
        idempotencyKey: "avw-idem-missing-url",
        snapshotFingerprint: "f".repeat(64),
        authorizedBy: "桌面用户",
        item: {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-02",
          prompt: "禁重下新单",
          count: 1,
          platform: "mock",
          model: "lib-image-2.6-s",
          scenario: "success",
          references: [],
        },
        concurrencyLimit: 2,
      },
    };
    await appendFile(path.join(fixture.projectRoot, AVW_DIR_NAME, TASKS_JSONL_FILE_NAME), `${JSON.stringify(syntheticLine)}\n`, "utf8");
    const manager2 = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 5,
      settings,
    });
    const retryBlocked = await manager2.retryFailedTask(syntheticId);
    expect(retryBlocked.ok).toBe(false);
    if (!retryBlocked.ok) expect(retryBlocked.error.code).toBe("redownload-unavailable");
    expect(platform.metrics?.()?.submitCalls).toBe(1);

    // clearTaskHistory 绝不隐藏 submission-uncertain，且 AI 在途去重仍能感知该任务。
    const uncertainAi = await manager2.submitAiGeneration({
      conversationId: "conv-uncert",
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-03", prompt: "失联保留", count: 1, scenario: "submission-uncertain" }],
    });
    expect(uncertainAi.ok).toBe(true);
    await manager2.whenSettled();
    const uncertId = uncertainAi.ok && uncertainAi.data.mode === "submitted" ? uncertainAi.data.tasks[0]!.id : "";
    const clearRes = await manager2.clearTaskHistory([uncertId]);
    expect(clearRes.ok).toBe(false);
    if (!clearRes.ok) expect(clearRes.error.code).toBe("history-clear-invalid");
    expect(manager2.listTasks().some((t) => t.id === uncertId)).toBe(true);
    const dedupCheck = await manager2.submitAiGeneration({
      conversationId: "conv-uncert-2",
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-03", prompt: "失联保留", count: 1, scenario: "submission-uncertain" }],
    });
    expect(dedupCheck.ok).toBe(true);
    if (dedupCheck.ok) expect(dedupCheck.data.mode).toBe("deduplicated");
    expect(platform.metrics?.()?.submitCalls).toBe(2);
  });

  it("generateFreeformDraft 不污染正式素材记录、完成后自动就地入库且零孤立/零误阻生视频", async () => {
    const fixture = await createE8Fixture("b2b-freeform");
    cleanups.push(() => fixture.cleanup());
    const mediaRecordsDir = path.join(fixture.projectRoot, "素材记录");
    const beforeRecords = existsSync(mediaRecordsDir) ? await readdir(mediaRecordsDir, { recursive: true }) : [];
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({ projectRoot: fixture.projectRoot, generationPlatform: platform, generationPollIntervalMs: 5 });

    const preview = await generateFreeformDraft(fixture.projectRoot, manager, {
      modality: "image",
      prompt: "测试镜头同名自由草稿",
      title: "镜头-001",
      count: 1,
      references: [],
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    const submit = await generateFreeformDraft(fixture.projectRoot, manager, {
      modality: "image",
      prompt: "测试镜头同名自由草稿",
      title: "镜头-001",
      count: 1,
      references: [],
      authorized: true,
      authorizedBy: "桌面创作者",
      snapshot: preview.data.snapshot,
    });
    expect(submit.ok).toBe(true);
    await manager.whenSettled();

    const afterRecords = existsSync(mediaRecordsDir) ? await readdir(mediaRecordsDir, { recursive: true }) : [];
    expect(afterRecords).toEqual(beforeRecords);
    const refs = await listReferences(fixture.projectRoot, { filter: "freeform_gen" });
    expect(refs.items).toHaveLength(1);
    expect(refs.items[0]!.origin).toBe("freeform_gen");
    expect(refs.items[0]!.relativePath.startsWith("assets/library/drafts/")).toBe(true);
    expect(refs.items[0]!.missingOnDisk).toBe(false);

    const orphans = await findOrphanReferenceFiles(fixture.projectRoot);
    expect(orphans).toHaveLength(0);

    const gate = await inspectStep4KeyframeGate(fixture.projectRoot, [{ objectId: "镜头-001", category: "video" }]);
    expect(gate.required).toBe(false);
    expect(gate.passed).toBe(true);
  });

  it("Round-2 审计回归：payment-failed 重跑禁误走补下载、非终态/已成功拦截、保留 extraParams、混合超50、部分去重与 JPEG DataURL 读取", async () => {
    const fixture = await createE8Fixture("b2b-round2");
    cleanups.push(() => fixture.cleanup());
    const settings = await makeAiTestSettings("direct", {
      imageMaxItems: 50,
      imageMaxCredits: 5000,
      videoMaxItems: 20,
      videoMaxCredits: 5000,
      confirmVideoAlways: false,
    });
    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0, paymentFailDelayMs: 0 } });
    const manager = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 5,
      settings,
    });

    // 1. payment-failed 与同批 paused-for-auth 兄弟 + 已成功任务重试校验
    const soundModel = LIBTV_VIDEO_MODELS.find((m) => "enableSound" in (m.properties ?? {}));
    const videoPreview = await previewFreeformOrder(fixture.projectRoot, {
      modality: "video",
      ...(soundModel ? { model: soundModel.key } : {}),
      prompt: "付费失败真重跑",
      references: [],
    });
    expect(videoPreview).toMatchObject({ ok: true });
    if (!videoPreview.ok) return;
    const expectedExtraParams = videoPreview.soundOffParam !== undefined
      ? { enableSound: videoPreview.soundOffParam }
      : { silentDraft: true };

    const payFailPrep = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: "自由视频-01",
          category: "video",
          purpose: "视频",
          prompt: "付费失败真重跑",
          count: 1,
          model: videoPreview.modelKey,
          modeType: videoPreview.modeType,
          scenario: "payment-failed",
          extraParams: expectedExtraParams,
          targetOutputDir: "assets/library/drafts",
        },
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-02",
          prompt: "兄弟任务随之暂停",
          count: 1,
          scenario: "success",
        },
      ],
      concurrencyLimit: 1,
      skipKeyframeGate: true,
    });
    expect(payFailPrep).toEqual({ ok: true, data: expect.anything() });
    if (!payFailPrep.ok) return;
    const payAuth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "创作者", snapshot: payFailPrep.data });
    expect(payAuth).toMatchObject({ ok: true });
    if (!payAuth.ok) return;
    await manager.whenSettled();

    const failedTask = manager.getTask(payAuth.data.tasks[0]!.id)!;
    const pausedSibling = manager.getTask(payAuth.data.tasks[1]!.id)!;
    expect(failedTask.state).toBe("finished");
    expect(failedTask.lifecycleState).toBe("failed");
    expect(failedTask.failureClass).toBe("remote-failed");
    expect(pausedSibling.lifecycleState).toBe("paused-for-auth");

    // 确认 payment-failed 在 platform.downloadFromUrl 也不允许伪造成功（既无有效 cdnUrl，且非 completed 必拒）
    const pTaskId = failedTask.platformReceipt?.platformTaskId ?? "mock-missing";
    await expect(platform.downloadFromUrl!(`https://cdn.example.invalid/mock/${pTaskId}.mp4`)).rejects.toThrow();

    // 暂停态 sibling 调 retryFailedTask 必须被 retry-not-allowed 拒绝
    const pausedRetry = await manager.retryFailedTask(pausedSibling.id);
    expect(pausedRetry.ok).toBe(false);
    if (!pausedRetry.ok) expect(pausedRetry.error.code).toBe("retry-not-allowed");

    // payment-failed 调 retryFailedTask 走新发单重跑并保留 extraParams（绝不伪造 succeeded）
    const retried = await manager.retryFailedTask(failedTask.id);
    expect(retried).toMatchObject({ ok: true });
    if (!retried.ok) return;
    expect(retried.data.id).not.toBe(failedTask.id);
    expect(retried.data.generation?.item.extraParams).toEqual(expectedExtraParams);
    await manager.whenSettled();

    // 已完成成功任务也禁止 retryFailedTask，避免重复扣费
    const okPrep = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-03", prompt: "一次成功", count: 1 }],
    });
    expect(okPrep.ok).toBe(true);
    if (!okPrep.ok) return;
    const okAuth = await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "创作者", snapshot: okPrep.data });
    expect(okAuth.ok).toBe(true);
    if (!okAuth.ok) return;
    await manager.whenSettled();
    const okRetry = await manager.retryFailedTask(okAuth.data.tasks[0]!.id);
    expect(okRetry.ok).toBe(false);
    if (!okRetry.ok) expect(okRetry.error.code).toBe("retry-not-allowed");

    // 2. 混合模态（42 图 + 10 视 = 52 项）在 confirmVideoAlways=false 时也必须进入 needs-confirmation + continuationEligible
    const mixedOver50 = [
      ...Array.from({ length: 42 }, (_, idx) => ({
        objectId: "镜头-001",
        category: "keyframe" as const,
        purpose: `关键帧-${idx + 1}`,
        prompt: `图${idx + 1}`,
        count: 1,
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        objectId: `自由视频-${idx + 1}`,
        category: "video" as const,
        purpose: "视频",
        prompt: `视${idx + 1}`,
        count: 1,
        targetOutputDir: "assets/library/drafts",
      })),
    ];
    const mixedGate = await manager.submitAiGeneration({
      conversationId: "conv-mixed-52",
      items: mixedOver50,
      skipKeyframeGate: true,
    });
    expect(mixedGate).toEqual({ ok: true, data: expect.anything() });
    if (mixedGate.ok) {
      expect(mixedGate.data.mode).toBe("needs-confirmation");
      if (mixedGate.data.mode === "needs-confirmation") {
        expect(mixedGate.data.preview.quota.withinLimits).toBe(false);
        expect(mixedGate.data.continuationEligible).toBe(true);
      }
    }

    // 3. 混合批次去重：已有在途项 + 新项时剥离重复子项，仅新项下单
    const submitBeforePartial = platform.metrics?.()?.submitCalls ?? 0;
    const firstUncert = await manager.submitAiGeneration({
      conversationId: "conv-dedup-a",
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-09", prompt: "混合去重原单", count: 1, scenario: "submission-uncertain" }],
      skipKeyframeGate: true,
    });
    expect(firstUncert.ok).toBe(true);
    await manager.whenSettled();
    const afterFirst = platform.metrics?.()?.submitCalls ?? 0;
    expect(afterFirst).toBe(submitBeforePartial + 1);

    const partialRes = await manager.submitAiGeneration({
      conversationId: "conv-dedup-b",
      items: [
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-09", prompt: "混合去重原单", count: 1, scenario: "submission-uncertain" },
        { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-10", prompt: "全新独立项", count: 1 },
      ],
      skipKeyframeGate: true,
    });
    expect(partialRes.ok).toBe(true);
    await manager.whenSettled();
    if (partialRes.ok && partialRes.data.mode === "submitted") {
      expect(partialRes.data.tasks).toHaveLength(1);
    }
    expect(platform.metrics?.()?.submitCalls).toBe(afterFirst + 1);

    // 4. readReferenceImageDataUrl 正确读回 JPEG DataURL，对缺失/不存在 ID 结构化拒绝
    const dqtPayload = Buffer.alloc(65, 1);
    dqtPayload[0] = 0;
    const sof0 = Buffer.from([8, 0, 8, 0, 8, 1, 1, 0x11, 0]);
    const dhtDc = Buffer.from([0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const dhtAc = Buffer.from([0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00]);
    const sos = Buffer.from([1, 1, 0x00, 0, 63, 0]);
    const jpegSeg = (marker: number, data: Buffer) => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(data.length + 2, 0);
      return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
    };
    const minimalJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      jpegSeg(0xdb, dqtPayload),
      jpegSeg(0xc0, sof0),
      jpegSeg(0xc4, dhtDc),
      jpegSeg(0xc4, dhtAc),
      jpegSeg(0xda, sos),
      Buffer.from([0x00, 0xff, 0xd9]),
    ]);
    const importedJpeg = await importReferenceAsset(fixture.projectRoot, {
      bytesBase64: minimalJpeg.toString("base64"),
      fileName: "crop-src.jpg",
      origin: "external",
    });
    expect(importedJpeg.ok).toBe(true);
    if (!importedJpeg.ok) return;
    const dataUrlRes = await readReferenceImageDataUrl(fixture.projectRoot, importedJpeg.item.id);
    expect(dataUrlRes.ok).toBe(true);
    if (dataUrlRes.ok) {
      expect(dataUrlRes.mime).toBe("image/jpeg");
      expect(dataUrlRes.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    }
    const missingDataUrl = await readReferenceImageDataUrl(fixture.projectRoot, "ref-nonexistent");
    expect(missingDataUrl.ok).toBe(false);
  });

  it("Round-2 回归：参考库路由失败统一返回 error 包裹信封；readonly 拦截任务与续做写操作", async () => {
    const fixture = await createE8Fixture("b2b-r2-routes-readonly");
    cleanups.push(() => fixture.cleanup());
    const settings = createSettingsRuntime({ directory: null });
    await settings.save({ writeMode: "approval" });
    const session = createProjectSession({ settings });
    cleanups.push(() => session.close());
    const opened = await session.openProject(fixture.projectRoot);
    expect(opened.ok).toBe(true);

    const callRoute = async (method: string, routePath: string, body?: unknown) => {
      const chunks: string[] = [];
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")]) as unknown as import("node:http").IncomingMessage;
      (req as unknown as { method: string; url: string }).method = method;
      (req as unknown as { url: string }).url = routePath;
      const resHeaders = new Map<string, string>();
      let statusCode = 200;
      const res = {
        get statusCode() {
          return statusCode;
        },
        set statusCode(val: number) {
          statusCode = val;
        },
        setHeader(k: string, v: string) {
          resHeaders.set(k.toLowerCase(), v);
        },
        end(data?: string | Buffer) {
          if (data !== undefined) chunks.push(typeof data === "string" ? data : data.toString("utf8"));
        },
      } as unknown as import("node:http").ServerResponse;
      const handled = await handleGenerationRoutes({
        req,
        res,
        url: new URL(routePath, "http://127.0.0.1"),
        pathname: routePath,
        method,
        session,
        logsDirectory: null,
        servicePort: null,
      });
      expect(handled).toBe(true);
      return JSON.parse(chunks.join("")) as { ok: boolean; error?: { code: string; message: string }; code?: string };
    };

    // Important-3：/data-url 与 /crop 失败均返回 { ok: false, error: { code, message } } 而非平铺
    const dataUrlErr = await callRoute("GET", "/api/project/references/missing-id-xyz/data-url");
    expect(dataUrlErr.ok).toBe(false);
    expect(dataUrlErr.error?.code).toBe("reference-not-found");
    expect(dataUrlErr.error?.message).toBeTruthy();

    const cropErr = await callRoute("POST", "/api/project/references/missing-id-xyz/crop", {
      rect: { x: 0, y: 0, width: 10, height: 10 },
    });
    expect(cropErr.ok).toBe(false);
    expect(cropErr.error?.code).toBe("reference-not-found");
    expect(cropErr.error?.message).toBeTruthy();

    // Minor-1 & Round-4 Blocking：readonly 模式下拒绝 POST /api/tasks/:id/cancel、recheck-remote、redownloadTask、recheckRemoteTask、retryFailedTask、continueContinuationBatchGate、manageGenerationTaskGate
    await settings.save({ writeMode: "readonly" });
    const cancelErr = await callRoute("POST", "/api/tasks/any-id/cancel");
    expect(cancelErr.ok).toBe(false);
    expect(cancelErr.error?.code).toBe("write-mode-readonly");

    const recheckRouteErr = await callRoute("POST", "/api/tasks/any-id/recheck-remote");
    expect(recheckRouteErr.ok).toBe(false);
    expect(recheckRouteErr.error?.code).toBe("write-mode-readonly");

    const readonlyManager = await createTaskManager({
      projectRoot: fixture.projectRoot,
      readWriteMode: () => "readonly",
    });
    const redownloadErr = await readonlyManager.redownloadTask("any-id");
    expect(redownloadErr.ok).toBe(false);
    if (!redownloadErr.ok) expect(redownloadErr.error.code).toBe("write-mode-readonly");

    const recheckTaskErr = await readonlyManager.recheckRemoteTask("any-id");
    expect(recheckTaskErr.ok).toBe(false);
    if (!recheckTaskErr.ok) expect(recheckTaskErr.error.code).toBe("write-mode-readonly");

    const retryTaskErr = await readonlyManager.retryFailedTask("any-id");
    expect(retryTaskErr.ok).toBe(false);
    if (!retryTaskErr.ok) expect(retryTaskErr.error.code).toBe("write-mode-readonly");

    const readonlyHost: AiGateHost = {
      projectRoot: fixture.projectRoot,
      listTasks: () => [],
      getTask: () => ({
        id: "t-ro",
        type: "generation",
        state: "queued",
        flags: [],
        stages: [],
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      }),
      cancelTask: async () => ({ ok: false, error: { code: "unexpected", message: "unexpected" } }),
      prepareGenerationBatch: async () => ({ ok: false, error: { code: "unexpected", message: "unexpected" } }),
      authorizeGenerationBatch: async () => ({ ok: false, error: { code: "unexpected", message: "unexpected" } }),
      redownloadTask: async () => ({ ok: false, error: { code: "unexpected", message: "unexpected" } }),
      recheckRemoteTask: async () => ({ ok: false, error: { code: "unexpected", message: "unexpected" } }),
      retryFailedTask: async () => ({ ok: false, error: { code: "unexpected", message: "unexpected" } }),
      readWriteMode: () => "readonly",
      readAiAutoGenerate: () => false,
      readAiAutoGenerateLimits: () => ({ imageMaxItems: 12, imageMaxCredits: 1000, videoMaxItems: 2, videoMaxCredits: 3000, confirmVideoAlways: false }),
      readGlobalConcurrency: () => 2,
    };
    const contErr = await continueContinuationBatchGate(readonlyHost, { batchId: "b-1", action: "cancel" });
    expect(contErr.ok).toBe(false);
    if (!contErr.ok) expect(contErr.error.code).toBe("readonly-mode-forbidden");

    const manageErr = await manageGenerationTaskGate(readonlyHost, { taskId: "t-ro", action: "cancel-queued" });
    expect(manageErr.ok).toBe(false);
    if (!manageErr.ok) expect(manageErr.error.code).toBe("readonly-mode-forbidden");

    const manageRecheckErr = await manageGenerationTaskGate(readonlyHost, { taskId: "t-ro", action: "recheck-remote" });
    expect(manageRecheckErr.ok).toBe(false);
    if (!manageRecheckErr.ok) expect(manageRecheckErr.error.code).toBe("readonly-mode-forbidden");
  });
});
