import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startDesktopService } from "../src/service/main.js";
import { resolveAvwSafePath, trashDirPath } from "../src/service/persist/avw-paths.js";
import { readFailureStreak, shouldStripFailureCode, unlockFailureStreak } from "../src/service/project/failure-streak.js";
import { createProjectSession } from "../src/service/project/session.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import type { SettingsRuntime } from "../src/service/settings/types.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockPngBuffer, createMockGenerationPlatform, MockPlatformHttpError } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture } from "./helpers/project-fixture.js";

const FIXTURE_SHOT_DOC = {
  shotId: "shot-001",
  relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
} as const;

const cleanupQueue: Array<() => Promise<void> | void> = [];
const createFetchSpy = () => vi.spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof createFetchSpy> | null = null;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(async () => {
  for (const [url] of fetchSpy?.mock.calls ?? []) {
    expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1(?::\d+)?\//u);
  }
  fetchSpy?.mockRestore();
  fetchSpy = null;
  for (const release of cleanupQueue.splice(0).reverse()) {
    await release();
  }
});

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function apiJson<T = unknown>(
  baseUrl: string,
  token: string,
  method: "GET" | "POST" | "PUT",
  pathname: string,
  body?: unknown,
): Promise<{ status: number; body: { ok: boolean; data?: T; error?: { code?: string; message?: string } } }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: res.status,
    body: (await res.json()) as { ok: boolean; data?: T; error?: { code?: string; message?: string } },
  };
}

function makeSettingsWithConcurrency(
  writeMode: "readonly" | "approval" | "direct",
  concurrency: number,
): SettingsRuntime {
  const base = createSettingsRuntime({ directory: null, env: {} });
  return {
    ...base,
    writeMode: () => writeMode,
    writeModeInfo: () => ({ value: writeMode, source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null }),
    generationConcurrency: () => concurrency,
  };
}

describe("Wave 2 Step-5 跨树全链路集成（零外呼）", () => {
  it("接线 2：TaskManager 执行失败自动累计 failure-streak（401/网络/存盘失败剥离，实败 2 次锁定，成功清零）", async () => {
    const fixture = await createHealthCheckFixture("w2-w2");
    cleanupQueue.push(() => fixture.cleanup());

    const platform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0, paymentFailDelayMs: 0 } });
    const manager = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 5,
    });
    cleanupQueue.push(() => manager.whenSettled().catch(() => undefined));

    // 2.1 auth-401 / network-drop / local-save-failed 必须被剥离，连败计数保持 0
    for (const scenario of ["auth-401", "network-drop", "local-save-failed"] as const) {
      const prep = await manager.prepareGenerationBatch({
        items: [
          {
            objectId: FIXTURE_SHOT_DOC.shotId,
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: `剥离场景-${scenario}`,
            count: 1,
            scenario,
          },
        ],
      });
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const auth = await manager.authorizeGenerationBatch({
        authorized: true,
        authorizedBy: "测试员",
        snapshot: prep.data,
      });
      expect(auth.ok).toBe(true);
      await manager.whenSettled();
    }
    const afterStripped = await readFailureStreak(fixture.projectRoot, { shotId: FIXTURE_SHOT_DOC.shotId, modality: "image" });
    expect(afterStripped.anyLocked).toBe(false);
    expect(afterStripped.targets.reduce((sum, entry) => sum + entry.count, 0)).toBe(0);

    // 2.2 真实内容/账户失败（payment-failed）连续 2 次触发锁死
    for (let i = 1; i <= 2; i += 1) {
      const prep = await manager.prepareGenerationBatch({
        items: [
          {
            objectId: FIXTURE_SHOT_DOC.shotId,
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: `真实失败第${i}次`,
            count: 1,
            scenario: "payment-failed",
          },
        ],
      });
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prep.data });
      await manager.whenSettled();
    }
    const locked = await readFailureStreak(fixture.projectRoot, { shotId: FIXTURE_SHOT_DOC.shotId, modality: "image" });
    expect(locked.anyLocked).toBe(true);
    expect(locked.targets[0]?.count).toBe(2);

    // 2.3 生成成功一次后连败计数归零解锁
    const okPrep = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: FIXTURE_SHOT_DOC.shotId,
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "成功生成清零",
          count: 1,
          scenario: "success",
        },
      ],
    });
    expect(okPrep.ok).toBe(true);
    if (!okPrep.ok) return;
    await manager.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: okPrep.data });
    await manager.whenSettled();
    const cleared = await readFailureStreak(fixture.projectRoot, { shotId: FIXTURE_SHOT_DOC.shotId, modality: "image" });
    expect(cleared.anyLocked).toBe(false);
    expect(cleared.targets[0]?.count).toBe(0);
  });

  it("接线 4：clean-orphans 优先调用注入的 trashItem，未注入回落 .cranefilm/trash/", async () => {
    const fixture = await createHealthCheckFixture("w2-w34");
    cleanupQueue.push(() => fixture.cleanup());

    const settingsDir = await mkdtemp(path.join(os.tmpdir(), "avw-w2-settings-"));
    cleanupQueue.push(() => rm(settingsDir, { recursive: true, force: true }));
    const trashBinDir = await mkdtemp(path.join(os.tmpdir(), "avw-w2-os-trash-"));
    cleanupQueue.push(() => rm(trashBinDir, { recursive: true, force: true }));
    const trashedPaths: string[] = [];

    const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
    const serviceA = await startDesktopService({
      announce: false,
      settings,
      trashItem: async (absPath) => {
        trashedPaths.push(absPath);
        await rename(absPath, path.join(trashBinDir, path.basename(absPath)));
      },
    });
    cleanupQueue.push(() => serviceA.close());
    const baseA = `http://127.0.0.1:${serviceA.port}`;

    // 4.1 方式甲注入 trashItem：clean-orphans 移入注入回收站（不进 .cranefilm/trash/）
    await apiJson(baseA, serviceA.getToken(), "POST", "/api/project/open", { path: fixture.projectRoot });
    const refDir = path.join(fixture.projectRoot, "assets", "library", "references");
    await mkdir(refDir, { recursive: true });
    const orphanA = path.join(refDir, "orphan-a.png");
    await writeFile(orphanA, buildValidMockPngBuffer(4, 4, [10, 20, 30, 255]));

    const cleanA = await apiJson<{ trashed: Array<{ method: string; relativePath: string }> }>(
      baseA,
      serviceA.getToken(),
      "POST",
      "/api/project/references/clean-orphans",
      { confirmed: true },
    );
    expect(cleanA.body.ok).toBe(true);
    expect(cleanA.body.data?.trashed).toHaveLength(1);
    expect(cleanA.body.data?.trashed[0]?.method).toBe("os-trash");
    expect(trashedPaths.map((p) => path.basename(p))).toEqual(["orphan-a.png"]);
    expect(existsSync(orphanA)).toBe(false);

    await serviceA.close();

    // 4.2 方式乙未注入 trashItem：clean-orphans 自然回落到 .cranefilm/trash/
    const serviceB = await startDesktopService({ announce: false });
    cleanupQueue.push(() => serviceB.close());
    const baseB = `http://127.0.0.1:${serviceB.port}`;
    await apiJson(baseB, serviceB.getToken(), "POST", "/api/project/open", { path: fixture.projectRoot });

    const orphanB = path.join(refDir, "orphan-b.png");
    await writeFile(orphanB, buildValidMockPngBuffer(4, 4, [30, 40, 50, 255]));

    const cleanB = await apiJson<{ trashed: Array<{ method: string; trashPath?: string }> }>(
      baseB,
      serviceB.getToken(),
      "POST",
      "/api/project/references/clean-orphans",
      { confirmed: true },
    );
    expect(cleanB.body.ok).toBe(true);
    expect(cleanB.body.data?.trashed).toHaveLength(1);
    expect(cleanB.body.data?.trashed[0]?.method).toBe("avw-trash");
    expect((await readdir(trashDirPath(fixture.projectRoot))).some((f) => f.includes("orphan-b.png"))).toBe(true);
  });

  it("接线 5：提案应用 / 选片定版 / 分镜保存 / 结构应用 均自动暂停未发单排队任务为 paused-stale", async () => {
    const fixture = await createHealthCheckFixture("w2-w5");
    cleanupQueue.push(() => fixture.cleanup());

    const settings = makeSettingsWithConcurrency("approval", 1);

    let blockFirst = false;
    let firstBlocker = createDeferred();
    const platform = createMockGenerationPlatform({
      timings: { queueDelayMs: 0, generateDelayMs: 0 },
      hooks: {
        onBeforeSubmit: async () => {
          if (blockFirst) {
            await firstBlocker.promise;
          }
        },
      },
    });

    const service = await startDesktopService({
      announce: false,
      settings,
    });
    const session = createProjectSession({ settings, generationPlatform: platform, env: {} });
    cleanupQueue.push(async () => {
      firstBlocker.resolve();
      await session.tasks?.whenSettled().catch(() => undefined);
      await session.close();
      await service.close();
    });
    await session.openProject(fixture.projectRoot);

    // Seed 一张已归档关键帧候选，方便后面调用 session.mediaSelect
    const prepSeed = await session.tasks!.prepareGenerationBatch({
      items: [{ objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: "初始选片候选", count: 1 }],
    });
    expect(prepSeed.ok).toBe(true);
    if (!prepSeed.ok) return;
    await session.tasks!.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prepSeed.data });
    await session.tasks!.whenSettled();
    const assetsBefore = await session.mediaAssets(FIXTURE_SHOT_DOC.shotId);
    expect(assetsBefore.ok).toBe(true);
    const keyframeCandidate = assetsBefore.ok
      ? assetsBefore.data.assets.find((i) => i.identityKey.startsWith("keyframe:"))
      : undefined;
    expect(keyframeCandidate).toBeDefined();

    /** 辅助：在并发=1 时制造「#1 在提交前被阻住 + #2 处于 queued 未发单」，然后触发上游改动作并断言 #2 转 paused-stale。 */
    async function seedQueuedPair(tag: string): Promise<{ queuedTaskId: string; release: () => void }> {
      blockFirst = true;
      firstBlocker = createDeferred();
      const blocker = firstBlocker;
      const prep = await session.tasks!.prepareGenerationBatch({
        items: [
          { objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: `占道-${tag}`, count: 1 },
          { objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: `待暂停-${tag}`, count: 1 },
        ],
        concurrencyLimit: 1,
      });
      expect(prep.ok).toBe(true);
      if (!prep.ok) throw new Error(prep.error.message);
      const auth = await session.tasks!.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prep.data });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error(auth.error.message);
      await new Promise((r) => setTimeout(r, 15));
      return {
        queuedTaskId: auth.data.tasks[1]!.id,
        release: () => {
          blockFirst = false;
          blocker.resolve();
        },
      };
    }

    // 5.1 applyProposal 触发 pauseStaleBatchTasks
    const shotRaw = await readFile(path.join(fixture.projectRoot, FIXTURE_SHOT_DOC.relPath), "utf8");
    const savedProp = await session.proposalStore!.save({
      origin: { userMessage: "压缩镜头一时长", agentRestatement: "将镜头一目标时长改为 6 秒" },
      targets: [
        {
          relPath: FIXTURE_SHOT_DOC.relPath,
          anchor: { oldText: "- 目标时长：10秒" },
          newText: "- 目标时长：6秒",
          reason: "压缩节奏",
          baselineSha256: createHash("sha256").update(shotRaw, "utf8").digest("hex"),
        },
      ],
      shotIds: [FIXTURE_SHOT_DOC.shotId],
      requirements: { original: ["10秒"], newGoal: "6秒", candidateKeeps: [], conflicts: [] },
    });
    await session.confirmProposal(savedProp.id, [FIXTURE_SHOT_DOC.relPath]);

    const q1 = await seedQueuedPair("apply-proposal");
    const applied = await session.applyProposal(savedProp.id);
    expect(applied.ok).toBe(true);
    expect(session.tasks!.getTask(q1.queuedTaskId)).toMatchObject({
      lifecycleState: "paused-stale",
      pauseReason: "upstream-changed",
    });
    q1.release();
    await session.tasks!.whenSettled();

    // 5.2 mediaSelect 触发 pauseStaleBatchTasks
    const q2 = await seedQueuedPair("media-select");
    const selected = await session.mediaSelect({
      shotId: keyframeCandidate!.objectId,
      identityKey: keyframeCandidate!.identityKey,
      version: keyframeCandidate!.version,
      candidate: keyframeCandidate!.candidate,
    });
    expect(selected.ok).toBe(true);
    expect(session.tasks!.getTask(q2.queuedTaskId)).toMatchObject({
      lifecycleState: "paused-stale",
      pauseReason: "upstream-changed",
    });
    q2.release();
    await session.tasks!.whenSettled();
    await session.close();

    // 5.4 & 5.5 HTTP POST /api/project/storyboard/save 与 POST /api/project/structure/preview/:id/apply
    const base = `http://127.0.0.1:${service.port}`;
    await apiJson(base, service.getToken(), "POST", "/api/project/open", { path: fixture.projectRoot });
    const httpTasks = service.session.tasks!;

    const sbReview = await apiJson<{ scenes: Array<{ groups: Array<{ shots: Array<{ shotId: string; summarySha256: string; segments: Array<{ relPath: string; sha256: string }> }> }> }> }>(
      base,
      service.getToken(),
      "GET",
      "/api/project/storyboard",
    );
    const shotView = sbReview.body.data!.scenes[0]!.groups[0]!.shots[0]!;
    const prepHttp = await httpTasks.prepareGenerationBatch({
      items: [
        { objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: "HTTP占道1", count: 1, scenario: "slow" },
        { objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: "HTTP待暂停2", count: 1, scenario: "slow" },
      ],
      concurrencyLimit: 1,
    });
    expect(prepHttp.ok).toBe(true);
    if (!prepHttp.ok) return;
    const authHttp = await httpTasks.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prepHttp.data });
    expect(authHttp.ok).toBe(true);
    if (!authHttp.ok) return;
    const httpQueuedId = authHttp.data.tasks[1]!.id;

    // 5.4 POST /api/project/storyboard/save 触发 pauseStaleBatchTasks
    const savedSb = await apiJson(base, service.getToken(), "POST", "/api/project/storyboard/save", {
      shotId: shotView.shotId,
      baseline: {
        summarySha256: shotView.summarySha256,
        segments: shotView.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: { introduction: "联调更新的分镜介绍。" },
      segments: [],
    });
    expect(savedSb.body.ok).toBe(true);
    expect(httpTasks.getTask(httpQueuedId)).toMatchObject({
      lifecycleState: "paused-stale",
      pauseReason: "upstream-changed",
    });

    // 5.5 POST /api/project/structure/preview/:id/apply 触发 pauseStaleBatchTasks
    const structNow = await readStructureSnapshot(fixture.projectRoot);
    const shotNow = structNow.nodes.find((n) => n.kind === "shot")!;
    const prepStruct = await httpTasks.prepareGenerationBatch({
      items: [
        { objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: "结构占道1", count: 1, scenario: "slow" },
        { objectId: FIXTURE_SHOT_DOC.shotId, category: "keyframe", purpose: "关键帧-01", prompt: "结构待暂停2", count: 1, scenario: "slow" },
      ],
      concurrencyLimit: 1,
    });
    expect(prepStruct.ok).toBe(true);
    if (!prepStruct.ok) return;
    const authStruct = await httpTasks.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prepStruct.data });
    expect(authStruct.ok).toBe(true);
    if (!authStruct.ok) return;
    const previewRes = await apiJson<{ id: string; fingerprint: string; confirmationScope: string[] }>(
      base,
      service.getToken(),
      "POST",
      "/api/project/structure/preview",
      { operations: [{ type: "rename", nodeId: shotNow.id, name: "端点结构联调新名" }] },
    );
    expect(previewRes.body.ok).toBe(true);
    const previewData = previewRes.body.data!;
    const applyRes = await apiJson(
      base,
      service.getToken(),
      "POST",
      `/api/project/structure/preview/${previewData.id}/apply`,
      { fingerprint: previewData.fingerprint, confirmationScope: previewData.confirmationScope },
    );
    expect(applyRes.body.ok).toBe(true);
    expect(httpTasks.getTask(authStruct.data.tasks[1]!.id)).toMatchObject({
      lifecycleState: "paused-stale",
      pauseReason: "upstream-changed",
    });

    await httpTasks.cancelTask(authHttp.data.tasks[0]!.id);
    await httpTasks.cancelTask(authStruct.data.tasks[0]!.id);
    await httpTasks.whenSettled();
  });

  it("Round-2 回归：人读镜头号 D-469 统一归一化 + 503 限流剥离 + 解锁清零", async () => {
    const fixture = await createHealthCheckFixture("w2-r2-guards");
    cleanupQueue.push(() => fixture.cleanup());

    // 1. 503 / generation-rate-limited 耗尽重试后不得计入 D-469 连败
    expect(shouldStripFailureCode("generation-rate-limited")).toBe(true);
    expect(shouldStripFailureCode("generation-rate-limited", 503)).toBe(true);
    const inner503 = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0, paymentFailDelayMs: 0 } });
    const always503Platform = {
      ...inner503,
      async submit() {
        throw new MockPlatformHttpError({
          code: "generation-rate-limited",
          message: "模拟服务过载 HTTP 503",
          httpStatus: 503,
          retryAfterMs: 1,
        });
      },
    };
    const mgr503 = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: always503Platform,
      generationPollIntervalMs: 5,
    });
    cleanupQueue.push(() => mgr503.whenSettled().catch(() => undefined));
    const prep503 = await mgr503.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "503持续限流", count: 1 }],
    });
    expect(prep503.ok).toBe(true);
    if (!prep503.ok) return;
    await mgr503.authorizeGenerationBatch({ authorized: true, authorizedBy: "测试员", snapshot: prep503.data });
    await mgr503.whenSettled();
    const after503 = await readFailureStreak(fixture.projectRoot, { shotId: "镜头-001", modality: "image" });
    expect(after503.anyLocked).toBe(false);
    expect(after503.targets.reduce((sum, entry) => sum + entry.count, 0)).toBe(0);

    // 2. 人读编号「镜头-001」2 次真实失败后，「镜头-001」与「shot-001」同时锁定，且 unlockFailureStreak 同步解锁
    const basePlatform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0, paymentFailDelayMs: 0 } });
    const mgrFail = await createTaskManager({
      projectRoot: fixture.projectRoot,
      generationPlatform: basePlatform,
      generationPollIntervalMs: 5,
    });
    cleanupQueue.push(() => mgrFail.whenSettled().catch(() => undefined));

    for (let i = 1; i <= 2; i += 1) {
      const prepFail = await mgrFail.prepareGenerationBatch({
        items: [
          {
            objectId: "镜头-001",
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: `人读镜头实败第${i}次`,
            count: 1,
            scenario: "payment-failed",
          },
        ],
      });
      expect(prepFail.ok).toBe(true);
      if (!prepFail.ok) return;
      await mgrFail.authorizeGenerationBatch({
        authorized: true,
        authorizedBy: "测试员",
        snapshot: prepFail.data,
      });
      await mgrFail.whenSettled();
    }
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "镜头-001", modality: "image" })).anyLocked).toBe(true);
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "shot-001", modality: "image" })).anyLocked).toBe(true);

    await unlockFailureStreak({ projectRoot: fixture.projectRoot, shotId: "镜头-001", modality: "image", trigger: "user-changed-direction" });
    expect((await readFailureStreak(fixture.projectRoot, { shotId: "shot-001", modality: "image" })).anyLocked).toBe(false);
  });

  it("Round-3 回归：双旧键合并读取解锁", async () => {
    const fixture = await createHealthCheckFixture("w2-r3-guards");
    cleanupQueue.push(() => fixture.cleanup());

    const streakPath = resolveAvwSafePath(fixture.projectRoot, "failure-streak.json");
    await mkdir(path.dirname(streakPath), { recursive: true });
    const nowIso = new Date().toISOString();
    await writeFile(
      streakPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: nowIso,
        targets: {
          "镜头-001::image": {
            key: "镜头-001::image",
            shotId: "镜头-001",
            modality: "image",
            count: 1,
            locked: false,
            lastErrorCode: "err-a",
            lastErrorSummary: "旧键失败1",
            recentFailures: [{ at: "2026-12-08T00:00:01Z", errorCode: "err-a", summary: "旧键失败1" }],
            updatedAt: "2026-12-08T00:00:01Z",
            lastResetAt: null,
            lastResetTrigger: null,
          },
          "shot-001::image": {
            key: "shot-001::image",
            shotId: "shot-001",
            modality: "image",
            count: 1,
            locked: false,
            lastErrorCode: "err-b",
            lastErrorSummary: "旧键失败2",
            recentFailures: [{ at: "2026-12-08T00:00:02Z", errorCode: "err-b", summary: "旧键失败2" }],
            updatedAt: "2026-12-08T00:00:02Z",
            lastResetAt: null,
            lastResetTrigger: null,
          },
        },
      }),
      "utf8",
    );
    const mergedRead = await readFailureStreak(fixture.projectRoot, { shotId: "镜头-001", modality: "image" });
    expect(mergedRead.anyLocked).toBe(true);
    expect(mergedRead.targets).toHaveLength(1);
    expect(mergedRead.targets[0]?.count).toBe(2);

    const unlockedMerged = await unlockFailureStreak({
      projectRoot: fixture.projectRoot,
      shotId: "镜头-001",
      modality: "image",
      trigger: "user-changed-direction",
    });
    expect(unlockedMerged).toHaveLength(1);
    expect(unlockedMerged[0]?.key).toBe("shot-001::image");
    const rawAfterUnlock = JSON.parse(await readFile(streakPath, "utf8")) as { targets: Record<string, unknown> };
    expect(Object.keys(rawAfterUnlock.targets)).toEqual(["shot-001::image"]);
  });
});
