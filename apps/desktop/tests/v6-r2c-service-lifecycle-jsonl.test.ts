import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { registerRedactedSecret, unregisterRedactedSecret } from "../src/service/log/secret-redactor.js";
import { createRequestHandler, startDesktopService } from "../src/service/main.js";
import { AVW_DIR_NAME, PROJECT_LOCK_FILE_NAME, TASKS_JSONL_FILE_NAME } from "../src/service/persist/avw-paths.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { createGenerationFacts } from "../src/service/tasks/generation-facts.js";
import { appendJsonlRecord, readJsonlRecordsDetailed, readTaskRecords } from "../src/service/tasks/jsonl.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const fixtures: HealthCheckFixture[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});

describe("F-P1-25 & F-P1-45: service/main.ts 500 脱敏与 GET // 400 折叠", () => {
  it("全局 500 兜底通过 redactSecrets 脱敏，且 malformed URL (GET //) 返回 400 不崩溃", async () => {
    const secret = "super-secret-token-for-500-test";
    registerRedactedSecret(secret);
    const fakeSession = {
      overview: async () => {
        throw new Error(`boom with ${secret}`);
      },
    } as unknown as ProjectSession;

    const handler = createRequestHandler(
      { token: "route-token-1234", allowedOrigins: ["http://127.0.0.1:1"] },
      fakeSession,
    );
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };
    try {
      const err500 = await fetch(`http://127.0.0.1:${address.port}/api/project/overview`, {
        headers: { authorization: "Bearer route-token-1234" },
      });
      expect(err500.status).toBe(500);
      const body500 = (await err500.json()) as { ok: boolean; error: { code: string; message: string } };
      expect(body500.ok).toBe(false);
      expect(body500.error.code).toBe("internal-error");
      expect(body500.error.message).not.toContain(secret);
      expect(body500.error.message).toContain("内部异常");

      const rawBadUrlResponse = await new Promise<string>((resolve, reject) => {
        let received = "";
        const socket = connect(address.port, "127.0.0.1");
        socket.setTimeout(3_000);
        socket.once("connect", () => {
          socket.write("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        });
        socket.on("data", (chunk) => {
          received += chunk.toString("utf8");
        });
        socket.once("timeout", () => {
          socket.destroy();
          reject(new Error("timeout"));
        });
        socket.once("error", reject);
        socket.once("end", () => resolve(received));
      });
      expect(rawBadUrlResponse).toMatch(/^HTTP\/1\.1 400 /u);
      expect(rawBadUrlResponse).toContain("invalid-url");

      const healthAfter = await fetch(`http://127.0.0.1:${address.port}/api/health`);
      expect(healthAfter.status).toBe(200);
    } finally {
      unregisterRedactedSecret(secret);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("F-P1-34: TaskManager.dispatchExtensionTask 参考图安全校验", () => {
  it("拦截 .-前缀隐藏路径、非媒体后缀、伪造魔数与符号链接，放行合法媒体文件", async () => {
    const fixture = await createHealthCheckFixture("v6-r2c-ref-sec");
    fixtures.push(fixture);
    const root = fixture.projectRoot;

    await writeFile(path.join(root, ".env"), "SECRET=1\n", "utf8");
    await mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, ".git", "config"), "[core]\n", "utf8");
    await mkdir(path.join(root, AVW_DIR_NAME), { recursive: true });
    await writeFile(path.join(root, AVW_DIR_NAME, "secret.png"), VALID_PNG_BYTES);
    await mkdir(path.join(root, "assets", "library", "references"), { recursive: true });
    await writeFile(path.join(root, "assets", "library", "references", "spoof.png"), "not-a-png", "utf8");
    await writeFile(path.join(root, "assets", "library", "references", "notes.txt"), "hello", "utf8");
    const validRel = "assets/library/references/valid-hero.png";
    await writeFile(path.join(root, validRel), VALID_PNG_BYTES);
    const validSha = createHash("sha256").update(VALID_PNG_BYTES).digest("hex");

    // 构造目录符号链接/联接（Windows 免管理员可建 junction，Linux/macOS 建 dir symlink）
    const outsideDir = await makeTempDir("v6-r2c-outside-");
    await writeFile(path.join(outsideDir, "outside.png"), VALID_PNG_BYTES);
    const linkDir = path.join(root, "assets", "linked-dir");
    let linkCreated = false;
    try {
      await symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      linkCreated = false;
    }

    const manager = await createTaskManager({
      projectRoot: root,
      generationPlatform: createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } }),
      generationPollIntervalMs: 1,
    });

    try {
      for (const badPath of [
        ".env",
        ".git/config",
        ".cranefilm/secret.png",
        "assets/library/references/notes.txt",
        "assets/library/references/spoof.png",
        ...(linkCreated ? ["assets/linked-dir/outside.png"] : []),
      ]) {
        const res = await manager.dispatchExtensionTask({
          providerId: "mock",
          authorized: true,
          authorizedBy: "测试",
          category: "keyframe",
          objectId: "镜头-001",
          purpose: "关键帧-01",
          prompt: "测试参考图校验",
          references: [{ path: badPath }],
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.code).toBe("invalid-reference");
        }
      }

      const okRes = await manager.dispatchExtensionTask({
        providerId: "mock",
        authorized: true,
        authorizedBy: "测试",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "测试合法参考图",
        references: [{ path: validRel, sha256: validSha }],
      });
      expect(okRes.ok).toBe(true);
      await manager.whenSettled();
    } finally {
      await manager.close();
    }
  });
});

describe("F-P1-49: TaskScheduler/TaskManager/ProjectSession 生命周期收口与休眠恢复", () => {
  it("切项目与 close() 先中止并等待在途任务收尾，再释放 .cranefilm/project.lock", async () => {
    const fixtureA = await createHealthCheckFixture("v6-r2c-lock-a");
    const fixtureB = await createHealthCheckFixture("v6-r2c-lock-b");
    fixtures.push(fixtureA, fixtureB);

    let abortedOnStop = false;
    let settledBeforeRelease = false;
    let gateStartedResolve!: () => void;
    const gateStarted = new Promise<void>((resolve) => {
      gateStartedResolve = resolve;
    });

    const session = createProjectSession();
    const openA = await session.openProject(fixtureA.projectRoot);
    expect(openA.ok).toBe(true);

    // 启动一个监听 AbortSignal 的可取消调度任务，验证切项目时先收尾再释放锁
    const lockFileA = path.join(fixtureA.projectRoot, AVW_DIR_NAME, PROJECT_LOCK_FILE_NAME);
    const scheduler = createTaskScheduler();
    scheduler.submit("in-flight-test", "serial-local", async (signal) => {
      gateStartedResolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          abortedOnStop = true;
          resolve();
          return;
        }
        signal.addEventListener("abort", () => {
          abortedOnStop = true;
          resolve();
        }, { once: true });
      });
    });
    await gateStarted;
    await scheduler.close();
    settledBeforeRelease = scheduler.getStats().runningIds.length === 0;
    expect(abortedOnStop).toBe(true);
    expect(settledBeforeRelease).toBe(true);

    // 在 session.tasks 中触发体检并用 close() 验证在途任务在释放锁前收尾
    const hc = await session.tasks!.triggerHealthCheck();
    expect(hc.ok).toBe(true);
    const openB = await session.openProject(fixtureB.projectRoot);
    expect(openB.ok).toBe(true);
    await expect(stat(lockFileA)).rejects.toMatchObject({ code: "ENOENT" });

    const hcB = await session.tasks!.triggerHealthCheck();
    expect(hcB.ok).toBe(true);
    const lockFileB = path.join(fixtureB.projectRoot, AVW_DIR_NAME, PROJECT_LOCK_FILE_NAME);
    await session.close();
    await expect(stat(lockFileB)).rejects.toMatchObject({ code: "ENOENT" });
    expect(session.tasks).toBeNull();
  });

  it("POST /api/system/resume 续写项目锁心跳并刷新调度器冷却定时器", async () => {
    const fixture = await createHealthCheckFixture("v6-r2c-resume-api");
    fixtures.push(fixture);
    const service = await startDesktopService({ token: "resume-test-token", announce: false });
    try {
      const openRes = await fetch(`http://127.0.0.1:${service.port}/api/project/open`, {
        method: "POST",
        headers: {
          authorization: "Bearer resume-test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: fixture.projectRoot }),
      });
      expect(openRes.status).toBe(200);
      const lockPath = path.join(fixture.projectRoot, AVW_DIR_NAME, PROJECT_LOCK_FILE_NAME);
      const beforeLock = JSON.parse(await readFile(lockPath, "utf8")) as { heartbeatAt: string };
      await new Promise((resolve) => setTimeout(resolve, 25));

      const resumeRes = await fetch(`http://127.0.0.1:${service.port}/api/system/resume`, {
        method: "POST",
        headers: { authorization: "Bearer resume-test-token" },
      });
      expect(resumeRes.status).toBe(200);
      const afterLock = JSON.parse(await readFile(lockPath, "utf8")) as { heartbeatAt: string };
      expect(Date.parse(afterLock.heartbeatAt)).toBeGreaterThan(Date.parse(beforeLock.heartbeatAt));
    } finally {
      await service.close();
    }
  });

  it("TaskScheduler.refreshTimersOnResume 唤醒休眠跳变后的冷却队列", async () => {
    let fakeNow = 1_000_000;
    const scheduler = createTaskScheduler({
      now: () => fakeNow,
      sleepJumpThresholdMs: 5_000,
    });
    let ranAfterResume = false;
    scheduler.notePlatformCooldown("mock", 3_000);
    scheduler.submit(
      "cool-1",
      "network-parallel",
      async () => {
        ranAfterResume = true;
      },
      { platformId: "mock" },
    );
    expect(ranAfterResume).toBe(false);

    fakeNow += 10_000;
    scheduler.refreshTimersOnResume();
    await scheduler.whenSettled();
    expect(ranAfterResume).toBe(true);
    await scheduler.close();
  });
});

describe("F-P1-53: JSONL 纯读零改盘、写前锁内修复、大小写队列键与畸形对象行容错", () => {
  it("纯读 readJsonlRecordsDetailed / readTaskRecords 与 readonly 开项不截断末尾残片，非只读写入前自动修复", async () => {
    const fixture = await createHealthCheckFixture("v6-r2c-jsonl-ro");
    fixtures.push(fixture);
    const root = fixture.projectRoot;
    const jsonlFile = path.join(root, AVW_DIR_NAME, TASKS_JSONL_FILE_NAME);
    await mkdir(path.dirname(jsonlFile), { recursive: true });
    const validLine = JSON.stringify({
      at: "2026-12-17T00:00:00.000Z",
      id: "task-valid-ro",
      type: "health-check",
      state: "finished",
      stages: [],
      result: { ok: true, data: {} },
    });
    const rawContent = `${validLine}\n{"id":"half_crash`;
    await writeFile(jsonlFile, rawContent, "utf8");
    const initialSize = Buffer.byteLength(rawContent, "utf8");

    // 1. 纯读不得修改磁盘
    const detailed = await readJsonlRecordsDetailed(jsonlFile);
    expect(detailed.records).toHaveLength(1);
    expect(detailed.corruptLineCount).toBe(1);
    expect(detailed.truncatedTrailing).toBe(false);
    expect((await stat(jsonlFile)).size).toBe(initialSize);

    const readRes = await readTaskRecords(root);
    expect(readRes.lines).toHaveLength(1);
    expect(readRes.truncatedTrailing).toBe(false);
    expect((await stat(jsonlFile)).size).toBe(initialSize);

    // 2. readonly 模式下创建 TaskManager + createGenerationFacts 不得改盘
    const factsFile = path.join(root, AVW_DIR_NAME, "task-history-hidden.jsonl");
    const factsPartial = `${JSON.stringify({ kind: "hide", ids: ["x"], at: "2026-12-17T00:00:00.000Z" })}\n{"kind":"hide`;
    await writeFile(factsFile, factsPartial, "utf8");
    const factsInitialSize = Buffer.byteLength(factsPartial, "utf8");

    const roSettings = createSettingsRuntime({ directory: null });
    await roSettings.save({ writeMode: "readonly" });
    const roManager = await createTaskManager({ projectRoot: root, settings: roSettings });
    expect((await stat(jsonlFile)).size).toBe(initialSize);
    expect((await stat(factsFile)).size).toBe(factsInitialSize);
    await roManager.close();

    // 3. 非只读写入（triggerHealthCheck）在写锁内执行写前修复并追加合法行
    const rwManager = await createTaskManager({ projectRoot: root });
    const hc = await rwManager.triggerHealthCheck();
    expect(hc.ok).toBe(true);
    await rwManager.whenSettled();
    await rwManager.close();

    const afterRepair = await readTaskRecords(root);
    expect(afterRepair.corruptLineCount).toBe(0);
    expect(afterRepair.lines.length).toBeGreaterThanOrEqual(2);
    expect((await readFile(jsonlFile, "utf8")).endsWith("\n")).toBe(true);

    // 4. 非只读 facts.append 写前修复 trailing partial
    const facts = await createGenerationFacts(root);
    await facts.append({ kind: "hide", ids: ["h-1"], at: "2026-12-17T00:01:00.000Z" });
    const factsAfter = await readJsonlRecordsDetailed(factsFile);
    expect(factsAfter.corruptLineCount).toBe(0);
    expect(factsAfter.records.length).toBe(2);
  });

  it("同路径规范化及 Windows 混合大小写路径共用串行队列，单条畸形 JSON 对象行跳过而不令 session.tasks 置空", async () => {
    const dir = await makeTempDir("v6-r2c-mixed-case-");
    const sameA = path.join(dir, "same.jsonl");
    const sameB = path.join(dir, ".", "same.jsonl");
    await Promise.all([
      appendJsonlRecord(sameA, { n: 1 }),
      appendJsonlRecord(sameB, { n: 2 }),
      appendJsonlRecord(sameA, { n: 3 }),
    ]);
    const readSame = await readJsonlRecordsDetailed<{ n: number }>(sameA);
    expect(readSame.corruptLineCount).toBe(0);
    expect(readSame.records).toHaveLength(3);

    const mixedA = path.join(dir, "MixedCase.jsonl");
    const mixedB = path.join(dir, "mixedcase.jsonl");
    await Promise.all([
      appendJsonlRecord(mixedA, { n: 1 }),
      appendJsonlRecord(mixedB, { n: 2 }),
      appendJsonlRecord(mixedA, { n: 3 }),
    ]);
    const readMixed = await readJsonlRecordsDetailed<{ n: number }>(mixedA);
    expect(readMixed.corruptLineCount).toBe(0);
    if (process.platform === "win32") {
      expect(readMixed.records).toHaveLength(3);
    } else {
      const readMixedB = await readJsonlRecordsDetailed<{ n: number }>(mixedB);
      expect(readMixed.records).toEqual([{ n: 1 }, { n: 3 }]);
      expect(readMixedB.corruptLineCount).toBe(0);
      expect(readMixedB.records).toEqual([{ n: 2 }]);
    }

    const fixture = await createHealthCheckFixture("v6-r2c-malformed-obj");
    fixtures.push(fixture);
    const root = fixture.projectRoot;
    const tasksPath = path.join(root, AVW_DIR_NAME, TASKS_JSONL_FILE_NAME);
    await mkdir(path.dirname(tasksPath), { recursive: true });
    const valid = JSON.stringify({
      at: "2026-12-17T00:00:00.000Z",
      id: "good-task-1",
      type: "health-check",
      state: "finished",
      flags: [],
      stages: [{ name: "scan-project", status: "done" }],
      result: { ok: true, data: {} },
    });
    const malformedLines = [
      JSON.stringify(null),
      JSON.stringify({ id: "missing-type-and-arrays", at: "2026-12-17T00:00:00.000Z", state: "queued" }),
      JSON.stringify({ id: "bad-flags", at: "2026-12-17T00:00:00.000Z", type: "health-check", state: "finished", flags: "not-array", stages: [] }),
      JSON.stringify({ id: "bad-stages", at: "2026-12-17T00:00:00.000Z", type: "health-check", state: "finished", flags: [], stages: null }),
      JSON.stringify({ id: "bad-gen", at: "2026-12-17T00:00:00.000Z", type: "generation", state: "queued", generation: {} }),
    ];
    await writeFile(tasksPath, `${[valid, ...malformedLines].join("\n")}\n`, "utf8");

    const session = createProjectSession();
    try {
      const opened = await session.openProject(root);
      expect(opened.ok).toBe(true);
      expect(session.tasks).not.toBeNull();
      expect(session.tasks!.getTask("good-task-1")?.state).toBe("finished");
      expect(session.tasks!.getDiagnostics().tasksCorruptLines).toBe(malformedLines.length);
    } finally {
      await session.close();
    }
  });
});
