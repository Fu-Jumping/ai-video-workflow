// 模块 2D 后端与双模式 IPC 测试：
// 1. 严格路径白/黑名单过滤（放行 review-queue / annotations / baseline / proposals / shot-overrides / 00~07 / config / media；严格忽略 project.lock 心跳、.write.lock、.review.lock、session-events、tasks、snapshots、cache、archive、.tmp、.git、_views、.obsidian、导出、node_modules）；
// 2. 350ms 防抖聚合与 30 条去重上限（绝不夹带绝对路径）；
// 3. 耦合 withProjectWriteLock 的自写抑制计数 + 300ms 宽限期；
// 4. 真实 fs.watch 生命周期清理（close 后无句柄泄露，Windows 下可无 EBUSY 删除临时目录）与错误静默回退；
// 5. ProjectSession 集成监听：外部文件写入自动失效审核缓存并发射事件，切换/关闭即停听；
// 6. 模式乙（独立子进程）SERVICE_CHILD_PROJECT_EVENT 经 supervisor 转发至主进程回调。
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { FSWatcher, WatchListener } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withProjectFileLock } from "cranefilm/lib/project-file-lock";

import {
  SERVICE_CHILD_PROJECT_EVENT,
  SERVICE_CHILD_READY,
  SERVICE_CHILD_SHUTDOWN,
} from "../electron/service-child-protocol.js";
import { startServiceChild, type ServiceChildHandle } from "../electron/service-supervisor.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import {
  classifyProjectWatchedRelPath,
  createProjectWatcher,
  type ProjectFilesChangedEvent,
} from "../src/service/project/project-watcher.js";
import {
  clearInternalWriteSuppressionGrace,
  getActiveInternalWriteCount,
  isInternalProjectWriteActive,
  withProjectWriteLock,
} from "../src/service/project/project-write-lock.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const sessions: ProjectSession[] = [];
const childHandles: ServiceChildHandle[] = [];
const fixtures: HealthCheckFixture[] = [];
const servers: Array<{ server: Server; close(): Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeFsWatcher extends EventEmitter {
  closed = false;
  close(): void {
    this.closed = true;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil 超时（${timeoutMs}ms）`);
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

afterEach(async () => {
  for (const item of servers.splice(0)) {
    await item.close().catch(() => undefined);
  }
  for (const session of sessions.splice(0)) {
    await session.close().catch(() => undefined);
  }
  for (const handle of childHandles.splice(0)) {
    await handle.close().catch(() => undefined);
  }
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("模块 2D：零依赖双屏实时文件监听（project-watcher）", () => {
  it("白/黑名单过滤准确：放行正式与审核路径，严格忽略 project.lock 心跳、锁文件与高频噪音", () => {
    // 放行白名单
    expect(classifyProjectWatchedRelPath(".cranefilm\\review-queue\\batch-1.json")).toEqual({
      relPath: ".cranefilm/review-queue/batch-1.json",
      category: "review-queue",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm/review-annotations.json")).toEqual({
      relPath: ".cranefilm/review-annotations.json",
      category: "annotations",
    });
    expect(classifyProjectWatchedRelPath("文档\\智能体工作区\\待返修批注.md")).toEqual({
      relPath: "文档/智能体工作区/待返修批注.md",
      category: "annotations",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm/review-baseline/manifest.json")).toEqual({
      relPath: ".cranefilm/review-baseline/manifest.json",
      category: "baseline",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm/proposals/pending/prop-1.json")).toEqual({
      relPath: ".cranefilm/proposals/pending/prop-1.json",
      category: "review-queue",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm/shot-overrides.json")).toEqual({
      relPath: ".cranefilm/shot-overrides.json",
      category: "content",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm/sequence.json")).toEqual({
      relPath: ".cranefilm/sequence.json",
      category: "content",
    });
    expect(classifyProjectWatchedRelPath("01_概念策划\\剧本.md")).toEqual({
      relPath: "01_概念策划/剧本.md",
      category: "content",
    });
    expect(classifyProjectWatchedRelPath("07_发布物料/发布文案.json")).toEqual({
      relPath: "07_发布物料/发布文案.json",
      category: "content",
    });
    expect(classifyProjectWatchedRelPath("project.config.yaml")).toEqual({
      relPath: "project.config.yaml",
      category: "config",
    });
    expect(classifyProjectWatchedRelPath("deviations.yaml")).toEqual({
      relPath: "deviations.yaml",
      category: "config",
    });
    expect(classifyProjectWatchedRelPath("素材记录\\shot-001.yaml")).toEqual({
      relPath: "素材记录/shot-001.yaml",
      category: "media",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm\\references.json")).toEqual({
      relPath: ".cranefilm/references.json",
      category: "media",
    });
    expect(classifyProjectWatchedRelPath("assets\\library\\references\\ref_001.png")).toEqual({
      relPath: "assets/library/references/ref_001.png",
      category: "media",
    });
    expect(classifyProjectWatchedRelPath("assets/library/docs/DOC-0001/metadata.json")).toEqual({
      relPath: "assets/library/docs/DOC-0001/metadata.json",
      category: "media",
    });
    expect(classifyProjectWatchedRelPath(".cranefilm/dreamina-bindings.json")).toEqual({
      relPath: ".cranefilm/dreamina-bindings.json",
      category: "config",
    });

    // 严格黑名单（每 10 秒心跳、写锁、审阅锁、任务、日志、缓存、归档、临时文件、损坏备份、视图与外部目录）
    const ignoredCases = [
      ".cranefilm",
      ".cranefilm/project.lock",
      ".cranefilm/project.lock.takeover",
      ".cranefilm/.write.lock",
      ".cranefilm/.write.lock.recover",
      ".cranefilm/.review.lock",
      ".cranefilm/.review.lock.stale.1",
      ".cranefilm/session-events.jsonl",
      ".cranefilm/tasks.jsonl",
      ".cranefilm/tasks.md",
      ".cranefilm/snapshots/s1.json",
      ".cranefilm/cache/index.json",
      ".cranefilm/references.json.corrupt-1700000.bak",
      ".cranefilm/dreamina-bindings.json.corrupt-1700000.bak",
      "01_概念策划/剧本.md.bak",
      "assets/library/references/ref_001.png.BAK",
      "素材记录/shot-001.yaml.bak",
      ".cranefilm/.dreamina-bindings.json.123.tmp",
      "assets/library",
      "assets/library/.hidden.tmp",
      "assets/library/references/.copy.tmp",
      ".cranefilm/review-queue/archive/2026-12/batch-old.json",
      ".cranefilm/review-queue/.batch-1.json.123.tmp",
      ".tmp/scratch.md",
      "01_概念策划/.tmp/scratch.md",
      "01_概念策划/.剧本.md.123.tmp",
      ".git/HEAD",
      "03_分镜与镜头/.git/index",
      "_views/obsidian/dashboard.md",
      ".obsidian/workspace.json",
      "导出/cut.mp4",
      "node_modules/pkg/index.js",
      "04_关键帧生成/node_modules/pkg/index.js",
      "E:\\abs\\path\\01_概念策划\\剧本.md",
      "/etc/passwd",
      "../escape/01_概念策划/剧本.md",
    ];
    for (const candidate of ignoredCases) {
      expect(classifyProjectWatchedRelPath(candidate), `应忽略 ${candidate}`).toBeNull();
    }
  });

  it("350ms 防抖聚合、去重上限 30 条、忽略黑名单事件且在 watcher error 时静默降级关闭", async () => {
    vi.useFakeTimers();
    try {
      const root = path.resolve("E:/virtual-project");
      let fakeWatcher: FakeFsWatcher | null = null;
      let emitRaw: WatchListener<string> | null = null;
      const received: ProjectFilesChangedEvent[] = [];

      const handle = createProjectWatcher({
        projectRoot: root,
        debounceMs: 350,
        maxRelPaths: 30,
        isSuppressed: () => false,
        onChange: (event) => received.push(event),
        watchImpl: ((_dir: unknown, _opts: unknown, listener: WatchListener<string>) => {
          fakeWatcher = new FakeFsWatcher();
          emitRaw = listener;
          return fakeWatcher as unknown as FSWatcher;
        }) as unknown as typeof import("node:fs").watch,
      });

      expect(handle.active).toBe(true);
      // 触发黑名单心跳与写锁：不应触发任何事件
      emitRaw!("change", ".cranefilm\\project.lock");
      emitRaw!("change", ".cranefilm\\.write.lock");
      emitRaw!("change", ".cranefilm\\.review.lock");
      vi.advanceTimersByTime(400);
      expect(received).toHaveLength(0);

      // 短时间内触发超过 35 条不同路径与多个类别，验证防抖聚合与 30 条上限
      emitRaw!("rename", ".cranefilm\\review-queue\\batch-1.json");
      emitRaw!("change", "project.config.yaml");
      for (let i = 0; i < 35; i += 1) {
        emitRaw!("change", `03_分镜与镜头\\场-001\\镜头-${String(i).padStart(3, "0")}.md`);
      }
      // 尚未满 350ms，不应提前发射
      vi.advanceTimersByTime(300);
      expect(received).toHaveLength(0);

      vi.advanceTimersByTime(60);
      expect(received).toHaveLength(1);
      expect(received[0]!.projectRoot).toBe(root);
      expect(received[0]!.categories).toEqual(["review-queue", "content", "config"]);
      expect(received[0]!.relPaths).toHaveLength(30);
      expect(received[0]!.relPaths.every((rel) => !path.isAbsolute(rel) && !rel.includes("\\"))).toBe(true);

      // error 事件触发后自动安全关闭、不再发射后续事件
      fakeWatcher!.emit("error", new Error("EPERM watcher failed"));
      expect(handle.active).toBe(false);
      expect(fakeWatcher!.closed).toBe(true);
      emitRaw!("change", "01_概念策划/剧本.md");
      vi.advanceTimersByTime(400);
      expect(received).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("启动异常（如网络盘不支持 recursive）静默回退为非活跃句柄，绝不抛异常", () => {
    const handle = createProjectWatcher({
      projectRoot: path.resolve("E:/unsupported-fs"),
      onChange: () => undefined,
      watchImpl: (() => {
        throw new Error("ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
      }) as unknown as typeof import("node:fs").watch,
    });
    expect(handle.active).toBe(false);
    expect(() => handle.close()).not.toThrow();
  });

  it("自写抑制：withProjectWriteLock 持锁期间及释放后 300ms 宽限期抑制桌面自写事件，宽限期后恢复监听", async () => {
    const root = makeTempDir("avw-watcher-suppress-");
    let emitRaw: WatchListener<string> | null = null;
    const received: ProjectFilesChangedEvent[] = [];

    const handle = createProjectWatcher({
      projectRoot: root,
      debounceMs: 40,
      onChange: (event) => received.push(event),
      watchImpl: ((_dir: unknown, _opts: unknown, listener: WatchListener<string>) => {
        emitRaw = listener;
        return new FakeFsWatcher() as unknown as FSWatcher;
      }) as unknown as typeof import("node:fs").watch,
    });

    try {
      await withProjectWriteLock(root, async () => {
        expect(getActiveInternalWriteCount(root)).toBe(1);
        expect(isInternalProjectWriteActive(root)).toBe(true);
        // 锁内产生的文件变更必须被抑制
        emitRaw!("change", "01_概念策划\\剧本.md");
      });

      expect(getActiveInternalWriteCount(root)).toBe(0);
      // 刚释放锁后处于 300ms 宽限期内：延迟送达的自写 OS 事件依然被抑制
      expect(isInternalProjectWriteActive(root)).toBe(true);
      emitRaw!("change", "01_概念策划\\剧本.md");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(received).toHaveLength(0);

      // 宽限期过后（> 300ms）外部写入正常触发事件
      clearInternalWriteSuppressionGrace(root);
      expect(isInternalProjectWriteActive(root)).toBe(false);
      emitRaw!("change", "01_概念策划\\剧本.md");
      await waitUntil(() => received.length === 1, 2_000);
      expect(received[0]!.categories).toEqual(["content"]);
      expect(received[0]!.relPaths).toEqual(["01_概念策划/剧本.md"]);
    } finally {
      handle.close();
    }
  });

  it("真实 fs.watch 与 ProjectSession 集成：感知外部写盘、关闭后释放句柄无 Windows EBUSY", async () => {
    const fixture = await createHealthCheckFixture("avw-watcher-real");
    fixtures.push(fixture);
    const events: ProjectFilesChangedEvent[] = [];

    const session = createProjectSession({
      onProjectEvent: (event) => {
        events.push(event);
      },
    });
    sessions.push(session);

    const opened = await session.openProject(fixture.projectRoot);
    expect(opened.ok).toBe(true);

    // 外部（未经过桌面写锁）向项目写入正式文件与审阅队列文件
    const queueDir = path.join(fixture.projectRoot, ".cranefilm", "review-queue");
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(
      path.join(queueDir, "batch-ext-1.json"),
      JSON.stringify({ schemaVersion: 1, batchId: "batch-ext-1", status: "pending" }),
      "utf8",
    );
    writeFileSync(path.join(fixture.projectRoot, "01_概念策划", "剧本.md"), "# 剧本\n\n外部刚更新的内容。\n", "utf8");

    await waitUntil(() => events.length > 0, 5_000);
    const mergedCategories = new Set(events.flatMap((ev) => ev.categories));
    expect(mergedCategories.has("review-queue") || mergedCategories.has("content")).toBe(true);
    for (const ev of events) {
      expect(ev.relPaths.every((rel) => !path.isAbsolute(rel) && !rel.includes("\\"))).toBe(true);
    }

    // 关闭会话后必须释放 watcher 句柄，确保 Windows 下可直接删除临时目录不报 EBUSY
    await session.close();
    rmSync(fixture.projectRoot, { recursive: true, force: true });
  });

  it("模式乙（独立子进程）：子进程发射 avw-service-project-event 经 supervisor 转发给主进程回调", async () => {
    const workDir = makeTempDir("avw-watcher-child-ipc-");
    const sampleEvent: ProjectFilesChangedEvent = {
      projectRoot: path.resolve(workDir, "sample-proj"),
      categories: ["review-queue", "content"],
      relPaths: [".cranefilm/review-queue/batch-mode-b.json", "01_概念策划/剧本.md"],
      at: "2026-12-21T09:15:00.000Z",
    };

    const childScript = path.join(workDir, "fake-event-child.mjs");
    writeFileSync(
      childScript,
      `
import { createServer } from "node:http";
const send = (msg) => { try { process.send && process.send(msg); } catch {} };
const server = createServer((_req, res) => {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  send({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port, tokenSource: "internal" });
  setTimeout(() => {
    send({ type: ${JSON.stringify(SERVICE_CHILD_PROJECT_EVENT)}, event: ${JSON.stringify(sampleEvent)} });
  }, 60);
});
process.on("message", (msg) => {
  if (msg && msg.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
process.on("disconnect", () => process.exit(0));
`,
      "utf8",
    );

    const forwarded: ProjectFilesChangedEvent[] = [];
    const handle = await startServiceChild({
      childScript,
      onProjectEvent: (event) => forwarded.push(event),
    });
    childHandles.push(handle);

    await waitUntil(() => forwarded.length === 1, 5_000);
    expect(forwarded[0]).toEqual(sampleEvent);
  });

  it("P1-4：等待外部跨进程写锁期间不激活桌面自写抑制，避免吞掉外部 CLI/MCP 文件事件", async () => {
    const root = makeTempDir("avw-watcher-waitlock-");
    clearInternalWriteSuppressionGrace(root);

    let releaseExternal!: () => void;
    const externalHeld = new Promise<void>((resolve) => {
      releaseExternal = resolve;
    });
    let externalAcquired!: () => void;
    const externalReady = new Promise<void>((resolve) => {
      externalAcquired = resolve;
    });

    const externalPromise = withProjectFileLock(root, "project-write", async () => {
      externalAcquired();
      await externalHeld;
    });
    await externalReady;

    let desktopEntered = false;
    const desktopPromise = withProjectWriteLock(root, async () => {
      desktopEntered = true;
      expect(getActiveInternalWriteCount(root)).toBe(1);
      expect(isInternalProjectWriteActive(root)).toBe(true);
    });

    // 等锁期间桌面尚未持锁，自写抑制计数必须为 0 且不激活
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(desktopEntered).toBe(false);
    expect(getActiveInternalWriteCount(root)).toBe(0);
    expect(isInternalProjectWriteActive(root)).toBe(false);

    // 外部释放锁后，桌面正常拿锁执行并释放
    releaseExternal();
    await Promise.all([externalPromise, desktopPromise]);
    expect(desktopEntered).toBe(true);
    expect(getActiveInternalWriteCount(root)).toBe(0);
    expect(isInternalProjectWriteActive(root)).toBe(true);
    clearInternalWriteSuppressionGrace(root);
  });

  it("P1-1：外部新增镜头文件触发 watcher 后，立刻读 GET /api/project/documents?step=storyboard 可见新镜头", async () => {
    const fixture = await createHealthCheckFixture("avw-watcher-snapshot");
    fixtures.push(fixture);
    const events: ProjectFilesChangedEvent[] = [];

    const session = createProjectSession({
      onProjectEvent: (event) => {
        events.push(event);
      },
    });
    sessions.push(session);

    const config: AccessConfig = { token: "token-watcher-p1-1", allowedOrigins: [] };
    const server = createServer(((req: unknown, res: unknown) =>
      createRequestHandler(config, session)(req as never, res as never)) as never);
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    servers.push({
      server,
      close: () =>
        new Promise<void>((resolve) => {
          if (!server.listening) return resolve();
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    });
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };

    const openRes = await fetch(`${base}/api/project/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: fixture.projectRoot }),
    });
    expect(openRes.status).toBe(200);

    // 外部直接新增镜头-099（不经桌面 API）
    const newShotDir = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-099");
    mkdirSync(newShotDir, { recursive: true });
    writeFileSync(
      path.join(newShotDir, "00_镜头-099.md"),
      "# 镜头 099：外部新增远景\n\n- 观看顺序：99\n- 目标时长：5 秒\n",
      "utf8",
    );
    writeFileSync(
      path.join(newShotDir, "分镜-01.md"),
      "# 分镜-01\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：远景\n- **分镜时长**：5 秒\n",
      "utf8",
    );

    await waitUntil(
      () => events.some((ev) => ev.categories.includes("content") && ev.relPaths.some((p) => p.includes("镜头-099"))),
      5_000,
    );

    // 事件送达时 dataSource.snapshot 必须已完成重建，立刻读 storyboard 文档即可见到新镜头
    const docsRes = await fetch(`${base}/api/project/documents?step=storyboard`, { headers });
    expect(docsRes.status).toBe(200);
    const docsBody = (await docsRes.json()) as { ok: boolean; data: { documents: Array<{ relPath: string }> } };
    expect(docsBody.ok).toBe(true);
    expect(docsBody.data.documents.some((doc) => doc.relPath.includes("镜头-099"))).toBe(true);
  });

  it("P2-3：supervisor 转发事件清洗多余字段、非法类别与绝对路径并截断 relPaths 至 30 条", async () => {
    const workDir = makeTempDir("avw-watcher-child-sanitize-");
    const dirtyEvent = {
      projectRoot: path.resolve(workDir, "sample-proj"),
      categories: ["content", "invalid-cat", "content", "config"],
      relPaths: [
        "/abs/escape.md",
        "E:\\secret\\file.md",
        "../traverse.md",
        ...Array.from({ length: 35 }, (_, idx) => `01_概念策划\\doc-${idx + 1}.md`),
      ],
      at: "2026-12-21T09:16:00.000Z",
      extraSecret: "must-strip",
    };

    const childScript = path.join(workDir, "fake-dirty-event-child.mjs");
    writeFileSync(
      childScript,
      `
import { createServer } from "node:http";
const send = (msg) => { try { process.send && process.send(msg); } catch {} };
const server = createServer((_req, res) => {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: true, service: "cranefilm-desktop" }));
});
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  send({ type: ${JSON.stringify(SERVICE_CHILD_READY)}, port, tokenSource: "internal" });
  setTimeout(() => {
    send({ type: ${JSON.stringify(SERVICE_CHILD_PROJECT_EVENT)}, event: ${JSON.stringify(dirtyEvent)} });
  }, 60);
});
process.on("message", (msg) => {
  if (msg && msg.type === ${JSON.stringify(SERVICE_CHILD_SHUTDOWN)}) process.exit(0);
});
process.on("disconnect", () => process.exit(0));
`,
      "utf8",
    );

    const forwarded: ProjectFilesChangedEvent[] = [];
    const handle = await startServiceChild({
      childScript,
      onProjectEvent: (event) => forwarded.push(event),
    });
    childHandles.push(handle);

    await waitUntil(() => forwarded.length === 1, 5_000);
    expect(Object.keys(forwarded[0]!).sort()).toEqual(["at", "categories", "projectRoot", "relPaths"]);
    expect(forwarded[0]!.categories).toEqual(["content", "config"]);
    expect(forwarded[0]!.relPaths).toHaveLength(30);
    expect(forwarded[0]!.relPaths[0]).toBe("01_概念策划/doc-1.md");
  });
});
