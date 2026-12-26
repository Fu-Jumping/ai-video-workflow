import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { FSWatcher, WatchListener } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { PROJECT_WRITE_LOCK_REL_PATH, withProjectFileLock } from "cranefilm/lib/project-file-lock";

import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { atomicWriteFile } from "../src/service/project/atomic-write.js";
import {
  createProjectWatcher,
  DEFAULT_WATCHER_MAX_WAIT_MS,
  type ProjectFilesChangedEvent,
} from "../src/service/project/project-watcher.js";
import {
  clearInternalWriteSuppressionGrace,
  getActiveInternalWriteCount,
  isInternalProjectWriteActive,
  isInternalProjectWriteSuppressed,
  withProjectWriteLock,
} from "../src/service/project/project-write-lock.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const sessions: ProjectSession[] = [];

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

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil 超时（${timeoutMs}ms）`);
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) {
    await session.close().catch(() => undefined);
  }
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
  for (const dir of tempDirs.splice(0)) {
    clearInternalWriteSuppressionGrace(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("U-145 & U-147：按路径自写抑制、防抖 maxWait 上限、提案仓写锁与可撤销租约", () => {
  it("U-145：带 scopePrefixes 的写锁仅抑制目标前缀，绝不吞掉无关文件或外部 review-queue 变更", async () => {
    const root = makeTempDir("avw-p2-scoped-suppress-");
    let emitRaw: WatchListener<string> | null = null;
    const received: ProjectFilesChangedEvent[] = [];

    const handle = createProjectWatcher({
      projectRoot: root,
      debounceMs: 30,
      onChange: (event) => received.push(event),
      watchImpl: ((_dir: unknown, _opts: unknown, listener: WatchListener<string>) => {
        emitRaw = listener;
        return new FakeFsWatcher() as unknown as FSWatcher;
      }) as unknown as typeof import("node:fs").watch,
    });

    try {
      await withProjectWriteLock(
        root,
        async () => {
          expect(isInternalProjectWriteActive(root)).toBe(true);
          expect(isInternalProjectWriteSuppressed(root, ".cranefilm/proposals/pending/prop-20261226-0001.proposal.json")).toBe(true);
          expect(isInternalProjectWriteSuppressed(root, "01_概念策划/剧本.md")).toBe(false);
          expect(isInternalProjectWriteSuppressed(root, ".cranefilm/review-queue/batch-ext-1.json")).toBe(false);

          // 锁内：同前缀提案回声被抑制，但并发外部脚本与审阅批次变更必须放行
          emitRaw!("change", ".cranefilm\\proposals\\pending\\prop-20261226-0001.proposal.json");
          emitRaw!("change", "01_概念策划\\剧本.md");
          emitRaw!("rename", ".cranefilm\\review-queue\\batch-ext-1.json");
        },
        { scopePrefixes: [".cranefilm/proposals/"] },
      );

      await waitUntil(() => received.length >= 1, 2_000);
      const allRelPaths = received.flatMap((event) => event.relPaths);
      expect(allRelPaths).toContain("01_概念策划/剧本.md");
      expect(allRelPaths).toContain(".cranefilm/review-queue/batch-ext-1.json");
      expect(allRelPaths.some((rel) => rel.startsWith(".cranefilm/proposals/"))).toBe(false);
    } finally {
      handle.close();
    }
  });

  it("U-145：无 scopePrefixes 的写锁兼容抑制内容文件，但仍绝不吞掉外部 review-queue；atomicWriteFile 仅记录精确路径", async () => {
    const root = makeTempDir("avw-p2-unscoped-rq-");
    mkdirSync(path.join(root, "01_概念策划"), { recursive: true });

    await withProjectWriteLock(root, async () => {
      expect(isInternalProjectWriteSuppressed(root, "01_概念策划/剧本.md")).toBe(true);
      expect(isInternalProjectWriteSuppressed(root, ".cranefilm/review-queue/batch-ai-1.json")).toBe(false);
    });

    clearInternalWriteSuppressionGrace(root);
    const targetFile = path.join(root, "01_概念策划", "剧本.md");
    await atomicWriteFile(targetFile, "# 剧本\n\n已更新。\n", { allowedRoot: root });
    expect(isInternalProjectWriteSuppressed(root, "01_概念策划/剧本.md")).toBe(true);
    expect(isInternalProjectWriteSuppressed(root, "01_概念策划/大纲.md")).toBe(false);
  });

  it("U-145：createProjectWatcher 连续外部变更受 maxWaitMs 上限兜底，不会因尾沿重置无限饥饿", () => {
    vi.useFakeTimers();
    const root = path.resolve(tmpdir(), "avw-p2-max-wait-virtual");
    let emitRaw: WatchListener<string> | null = null;
    const received: ProjectFilesChangedEvent[] = [];

    expect(DEFAULT_WATCHER_MAX_WAIT_MS).toBe(1_500);
    const handle = createProjectWatcher({
      projectRoot: root,
      debounceMs: 350,
      maxWaitMs: 1_000,
      isSuppressed: () => false,
      onChange: (event) => received.push(event),
      watchImpl: ((_dir: unknown, _opts: unknown, listener: WatchListener<string>) => {
        emitRaw = listener;
        return new FakeFsWatcher() as unknown as FSWatcher;
      }) as unknown as typeof import("node:fs").watch,
    });

    try {
      // 每隔 200ms 持续涌入变更（小于 350ms 防抖间隔），纯尾沿防抖会无限推迟
      for (let tick = 0; tick < 6; tick += 1) {
        emitRaw!("change", `03_分镜与镜头\\场-001\\镜头-00${tick + 1}.md`);
        vi.advanceTimersByTime(200);
      }
      // 累计 1200ms >= maxWaitMs(1000ms)，此时至少已强制刷出一次批次
      expect(received.length).toBeGreaterThanOrEqual(1);
      expect(received[0]!.relPaths.length).toBeGreaterThanOrEqual(4);
    } finally {
      handle.close();
    }
  });

  it("U-145：proposal-store 写入纳入 withProjectWriteLock 跨进程写锁并抑制提案自写回声，只读方法零写入", async () => {
    const root = makeTempDir("avw-p2-proposal-lock-");
    const store = createFileProposalStore(root);

    // 读接口必须保持零写入（不创建 .cranefilm）
    expect(await store.listPending()).toEqual([]);
    expect(await store.listHandled()).toEqual([]);
    expect(await store.get("prop-20261226-0001")).toBeNull();
    expect(existsSync(path.join(root, ".cranefilm"))).toBe(false);

    // 当外部进程/调用持有 .write.lock 时，proposalStore.save 必须等待锁释放
    let releaseExternal!: () => void;
    const externalGate = new Promise<void>((resolve) => {
      releaseExternal = resolve;
    });
    let externalEntered!: () => void;
    const externalReady = new Promise<void>((resolve) => {
      externalEntered = resolve;
    });

    const externalLock = withProjectFileLock(root, "project-write", async () => {
      externalEntered();
      await externalGate;
    });
    await externalReady;

    let saveCompleted = false;
    const savePromise = store
      .save({
        origin: { userMessage: "调整台词", agentRestatement: "调整台词" },
        targets: [
          {
            relPath: "01_概念策划/剧本.md",
            anchor: { oldText: "旧台词" },
            newText: "新台词",
            reason: "测试提案写锁",
            baselineSha256: "a".repeat(64),
          },
        ],
        requirements: { original: [], newGoal: "测试", candidateKeeps: [], conflicts: [] },
      })
      .then((rec) => {
        saveCompleted = true;
        return rec;
      });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(saveCompleted).toBe(false);

    releaseExternal();
    const [_, saved] = await Promise.all([externalLock, savePromise]);
    expect(saveCompleted).toBe(true);
    expect(isInternalProjectWriteSuppressed(root, `.cranefilm/proposals/pending/${saved.id}.proposal.json`)).toBe(true);
    expect(isInternalProjectWriteSuppressed(root, "01_概念策划/剧本.md")).toBe(false);
    expect(existsSync(path.join(root, PROJECT_WRITE_LOCK_REL_PATH))).toBe(false);
  });

  it("U-145：ProjectSession 在外部连续变更下串行重建快照并交付最新状态", async () => {
    const fixture = await createHealthCheckFixture("p2-watcher-serial");
    fixtures.push(fixture);
    const events: ProjectFilesChangedEvent[] = [];

    const session = createProjectSession({
      onProjectEvent: (event) => {
        events.push(event);
      },
    });
    sessions.push(session);
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);

    const scriptPath = path.join(fixture.projectRoot, "01_概念策划", "剧本.md");
    writeFileSync(scriptPath, "# 剧本\n\n第一轮外部变更。\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(scriptPath, "# 剧本\n\n第二轮外部变更。\n", "utf8");

    await waitUntil(() => events.some((ev) => ev.relPaths.includes("01_概念策划/剧本.md")), 5_000);
    await session.close();
  });

  it("U-147：Desktop withProjectWriteLock 释放后租约立即作废，锁内脱离回调绝不绕过互斥排队", async () => {
    const root = makeTempDir("avw-p2-desktop-lease-");
    const lockPath = path.join(root, PROJECT_WRITE_LOCK_REL_PATH);
    const events: string[] = [];

    let triggerEscaped!: () => void;
    const escapedGate = new Promise<void>((resolve) => {
      triggerEscaped = resolve;
    });
    let escapedPromise!: Promise<void>;

    await withProjectWriteLock(root, async () => {
      expect(getActiveInternalWriteCount(root)).toBe(1);
      escapedPromise = escapedGate.then(async () => {
        await withProjectWriteLock(root, async () => {
          events.push("escaped:acquired");
          expect(getActiveInternalWriteCount(root)).toBe(1);
          expect(existsSync(lockPath)).toBe(true);
        });
      });
    });

    expect(getActiveInternalWriteCount(root)).toBe(0);
    expect(existsSync(lockPath)).toBe(false);

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let secondEntered!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });

    const secondHolder = withProjectWriteLock(root, async () => {
      events.push("holder2:acquired");
      secondEntered();
      await secondGate;
      events.push("holder2:releasing");
    });
    await secondReady;

    // 唤醒第一把锁内遗留的未 await 回调：由于租约已撤销，它必须等待 holder2 释放，绝不能绕锁抢跑
    triggerEscaped();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual(["holder2:acquired"]);

    releaseSecond();
    await Promise.all([secondHolder, escapedPromise]);
    expect(events).toEqual(["holder2:acquired", "holder2:releasing", "escaped:acquired"]);
    expect(getActiveInternalWriteCount(root)).toBe(0);
    expect(existsSync(lockPath)).toBe(false);
  });
});
