import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CliUserError } from "../src/lib/cli-errors.js";
import { assertExistingNonSymlinkDirectory, assertNonSymlinkDirectoryIfExists } from "../src/lib/fs-utils.js";
import {
  getHeldProjectFileLockLevels,
  LockOrderViolationError,
  PROJECT_REVIEW_LOCK_REL_PATH,
  PROJECT_WRITE_LOCK_REL_PATH,
  withProjectFileLock
} from "../src/lib/project-file-lock.js";
import {
  initOrReadReviewBaseline,
  pushReviewBatch,
  revertReviewFiles,
  withReviewFileLock
} from "../src/lib/review-queue.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.remove(dir).catch(() => undefined);
  }
});

describe("跨进程两级全序项目写锁（project-file-lock）", () => {
  it("支持同级重入（Level 1 → Level 1、Level 2 → Level 2），不发生自死锁", async () => {
    const root = await makeTempDir("avw-lock-reenter-");
    const result = await withProjectFileLock(root, "project-write", async () => {
      expect(getHeldProjectFileLockLevels(root)).toEqual([1]);
      return withProjectFileLock(root, "project-write", async () => {
        expect(getHeldProjectFileLockLevels(root)).toEqual([1]);
        return "l1-ok";
      });
    });
    expect(result).toBe("l1-ok");
    expect(getHeldProjectFileLockLevels(root)).toEqual([]);

    const l2Result = await withProjectFileLock(root, "review-queue", async () => {
      expect(getHeldProjectFileLockLevels(root)).toEqual([2]);
      return withProjectFileLock(root, "review-queue", async () => {
        expect(getHeldProjectFileLockLevels(root)).toEqual([2]);
        return "l2-ok";
      });
    });
    expect(l2Result).toBe("l2-ok");
    expect(getHeldProjectFileLockLevels(root)).toEqual([]);
  });

  it("支持正序嵌套（Level 1 → Level 2），并允许持 [1, 2] 时重入 Level 1", async () => {
    const root = await makeTempDir("avw-lock-nest-");
    const observed: number[][] = [];

    const out = await withProjectFileLock(root, "project-write", async () => {
      observed.push(getHeldProjectFileLockLevels(root));
      expect(await fs.pathExists(path.join(root, PROJECT_WRITE_LOCK_REL_PATH))).toBe(true);
      return withProjectFileLock(root, "review-queue", async () => {
        observed.push(getHeldProjectFileLockLevels(root));
        expect(await fs.pathExists(path.join(root, PROJECT_REVIEW_LOCK_REL_PATH))).toBe(true);
        return withProjectFileLock(root, "project-write", async () => {
          observed.push(getHeldProjectFileLockLevels(root));
          return "nested-ok";
        });
      });
    });

    expect(out).toBe("nested-ok");
    expect(observed).toEqual([[1], [1, 2], [1, 2]]);
    expect(await fs.pathExists(path.join(root, PROJECT_WRITE_LOCK_REL_PATH))).toBe(false);
    expect(await fs.pathExists(path.join(root, PROJECT_REVIEW_LOCK_REL_PATH))).toBe(false);
  });

  it("反序加锁（已持 Level 2 却请求 Level 1）立即抛出 LockOrderViolationError", async () => {
    const root = await makeTempDir("avw-lock-order-");

    await expect(
      withProjectFileLock(root, "review-queue", async () => {
        await withProjectFileLock(root, "project-write", async () => "never");
      })
    ).rejects.toThrow(LockOrderViolationError);

    try {
      await withReviewFileLock(root, { createAvwIfMissing: true }, async () => {
        await withProjectFileLock(root, "project-write", async () => "never");
      });
      expect.unreachable("应当抛出 LockOrderViolationError");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(LockOrderViolationError);
      const violation = error as LockOrderViolationError;
      expect(violation.code).toBe("lock-order-violation");
      expect(violation.heldLevels).toEqual([2]);
      expect(violation.requestedKind).toBe("project-write");
      expect(violation.requestedLevel).toBe(1);
    }
  });

  it("跨进程排他互斥：子进程持 .write.lock 期间父进程等待，子进程释放后立即接管", async () => {
    const root = await makeTempDir("avw-lock-xproc-");
    const avwDir = path.join(root, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".write.lock");
    const readyFlagPath = path.join(root, "child-locked.flag");
    const timelinePath = path.join(root, "timeline.jsonl");

    const childScript = `
      const fs = require("node:fs");
      const os = require("node:os");
      const lockPath = process.argv[1];
      const readyFlag = process.argv[2];
      const timeline = process.argv[3];
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), token: "child-tok", level: 1, createdAt: new Date().toISOString() }));
      fs.closeSync(fd);
      fs.appendFileSync(timeline, JSON.stringify({ actor: "child", phase: "acquired", at: Date.now() }) + "\\n");
      fs.writeFileSync(readyFlag, "ready");
      setTimeout(() => {
        fs.appendFileSync(timeline, JSON.stringify({ actor: "child", phase: "releasing", at: Date.now() }) + "\\n");
        fs.unlinkSync(lockPath);
        process.exit(0);
      }, 320);
    `;

    const child = spawn(process.execPath, ["-e", childScript, lockPath, readyFlagPath, timelinePath], {
      stdio: "ignore",
      windowsHide: true
    });

    const waitDeadline = Date.now() + 5_000;
    while (!(await fs.pathExists(readyFlagPath))) {
      if (Date.now() > waitDeadline) {
        child.kill();
        throw new Error("子进程未在预期时间内获取锁");
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    const parentWaitStarted = Date.now();
    await withProjectFileLock(root, "project-write", async () => {
      await fsp.appendFile(
        timelinePath,
        `${JSON.stringify({ actor: "parent", phase: "acquired", at: Date.now() })}\n`,
        "utf8"
      );
    });
    const elapsedMs = Date.now() - parentWaitStarted;

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("exit", () => resolve());
    });

    expect(elapsedMs).toBeGreaterThanOrEqual(200);
    const lines = (await fsp.readFile(timelinePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { actor: string; phase: string; at: number });
    expect(lines.map((entry) => `${entry.actor}:${entry.phase}`)).toEqual([
      "child:acquired",
      "child:releasing",
      "parent:acquired"
    ]);
    expect(await fs.pathExists(lockPath)).toBe(false);
  });

  it("陈旧锁回收：已退出进程锁与超过 30 秒陈旧锁可自动回收并清理残留", async () => {
    const root = await makeTempDir("avw-lock-stale-");
    const avwDir = path.join(root, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".write.lock");

    // 场景 1：死进程锁（由 isPidAlive 返回 false 模拟已崩溃进程）
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: 424242,
        host: os.hostname(),
        token: "dead-proc",
        level: 1,
        createdAt: new Date().toISOString()
      }),
      "utf8"
    );

    const recoveredDead = await withProjectFileLock(
      root,
      "project-write",
      async () => {
        const current = JSON.parse(await fsp.readFile(lockPath, "utf8")) as { pid: number; level: number };
        expect(current.pid).toBe(process.pid);
        expect(current.level).toBe(1);
        return "recovered-dead";
      },
      { isPidAlive: () => false }
    );
    expect(recoveredDead).toBe("recovered-dead");
    expect(await fs.pathExists(lockPath)).toBe(false);

    // 场景 2：超过 30 秒的陈旧锁（跨宿主机且 mtime 已过 35 秒）
    const staleDate = new Date(Date.now() - 35_000);
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: 12345,
        host: "other-crashed-host.local",
        token: "old-host",
        level: 1,
        createdAt: staleDate.toISOString()
      }),
      "utf8"
    );
    await fsp.utimes(lockPath, staleDate, staleDate);

    const recoveredAge = await withProjectFileLock(root, "project-write", async () => "recovered-age");
    expect(recoveredAge).toBe("recovered-age");
    expect(await fs.pathExists(lockPath)).toBe(false);
  });

  it("释放后零 .write.lock 残留，并清理本次临时新建的空 .cranefilm/ 目录", async () => {
    const root = await makeTempDir("avw-lock-clean-");
    const avwDir = path.join(root, ".cranefilm");
    expect(await fs.pathExists(avwDir)).toBe(false);

    await withProjectFileLock(root, "project-write", async () => {
      expect(await fs.pathExists(path.join(avwDir, ".write.lock"))).toBe(true);
    });
    // .cranefilm/ 本来不存在且回调未写入其他文件，释放后整个空 .cranefilm/ 被清理
    expect(await fs.pathExists(avwDir)).toBe(false);

    // 若 .cranefilm/ 原本已有其他文件，释放后仅移除 .write.lock，保留原有文件
    await fs.ensureDir(avwDir);
    await fsp.writeFile(path.join(avwDir, "project.lock"), "{}\n", "utf8");
    await withProjectFileLock(root, "project-write", async () => {
      expect(await fs.pathExists(path.join(avwDir, ".write.lock"))).toBe(true);
    });
    expect((await fsp.readdir(avwDir)).sort()).toEqual(["project.lock"]);
  });

  it("revertReviewFiles 遵循两级全序锁（先 Level 1 后 Level 2），持 Level 1 重入正常、仅持 Level 2 抛反序错", async () => {
    const root = await makeTempDir("avw-lock-revert-");
    await fsp.writeFile(
      path.join(root, "project.config.yaml"),
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  enhanced_flow:\n    enabled: true\n",
      "utf8"
    );
    const scriptDir = path.join(root, "01_概念策划");
    await fs.ensureDir(scriptDir);
    const scriptPath = path.join(scriptDir, "剧本.md");
    await fsp.writeFile(scriptPath, "# 剧本\n\n原始正文。\n", "utf8");

    await initOrReadReviewBaseline(root);
    await fsp.writeFile(scriptPath, "# 剧本\n\n外部修改正文。\n", "utf8");
    const pushed = await pushReviewBatch({
      projectRoot: root,
      title: "外部改动",
      summary: "测试全序锁撤销"
    });

    // 仅持有 Level 2 时调用 revertReviewFiles 必须立即触发 LockOrderViolationError
    await expect(
      withReviewFileLock(root, { createAvwIfMissing: false }, () =>
        revertReviewFiles(root, {
          batchId: pushed.batch.batchId,
          relPaths: ["01_概念策划/剧本.md"]
        })
      )
    ).rejects.toThrow(LockOrderViolationError);

    // 先持 Level 1（如桌面端 withProjectWriteLock）再调用 revertReviewFiles，重入 Level 1 并正序获取 Level 2，顺利撤销
    const reverted = await withProjectFileLock(root, "project-write", () =>
      revertReviewFiles(root, {
        batchId: pushed.batch.batchId,
        relPaths: ["01_概念策划/剧本.md"]
      })
    );
    expect(reverted.revertedRelPaths).toEqual(["01_概念策划/剧本.md"]);
    expect(await fsp.readFile(scriptPath, "utf8")).toBe("# 剧本\n\n原始正文。\n");
    expect(await fs.pathExists(path.join(root, PROJECT_WRITE_LOCK_REL_PATH))).toBe(false);
    expect(await fs.pathExists(path.join(root, PROJECT_REVIEW_LOCK_REL_PATH))).toBe(false);
  });

  it("P1-1: 锁释放等待在飞心跳收尾，并对验权 readFile 与 unlink 的瞬态 EPERM/EBUSY 自动退避重试", async () => {
    const root = await makeTempDir("avw-lock-p1-1-");
    const avwDir = path.join(root, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".write.lock");

    // 1) 在飞心跳收尾等待：utimes 被挂起时，finally 必须等待心跳完成后再 unlink
    const realUtimes = fsp.utimes.bind(fsp);
    let utimesStarted!: () => void;
    const utimesStartedPromise = new Promise<void>((resolve) => {
      utimesStarted = resolve;
    });
    let releaseUtimes!: () => void;
    const utimesGate = new Promise<void>((resolve) => {
      releaseUtimes = resolve;
    });
    const events: string[] = [];

    const utimesSpy = vi.spyOn(fsp, "utimes").mockImplementation(async (targetPath, atime, mtime) => {
      if (String(targetPath) === lockPath) {
        events.push("heartbeat:utimes-start");
        utimesStarted();
        await utimesGate;
        events.push("heartbeat:utimes-end");
      }
      return realUtimes(targetPath, atime, mtime);
    });

    // 2) finally 验权 readFile 与 unlink 各注入一次瞬态 EPERM / EBUSY，验证重试成功并彻底清锁
    const realReadFile = fsp.readFile.bind(fsp);
    const realUnlink = fsp.unlink.bind(fsp);
    let readInjected = false;
    let unlinkInjected = false;
    let inReleasePhase = false;

    vi.spyOn(fsp, "readFile").mockImplementation((async (filePath: Parameters<typeof fsp.readFile>[0], options?: Parameters<typeof fsp.readFile>[1]) => {
      if (inReleasePhase && !readInjected && String(filePath) === lockPath) {
        readInjected = true;
        throw Object.assign(new Error("transient EPERM on lock readFile"), { code: "EPERM" });
      }
      return realReadFile(filePath, options as never);
    }) as typeof fsp.readFile);

    vi.spyOn(fsp, "unlink").mockImplementation(async (filePath) => {
      if (String(filePath) === lockPath) {
        events.push("release:unlink-attempt");
        if (!unlinkInjected) {
          unlinkInjected = true;
          throw Object.assign(new Error("transient EBUSY on lock unlink"), { code: "EBUSY" });
        }
      }
      return realUnlink(filePath);
    });

    const lockPromise = withProjectFileLock(
      root,
      "project-write",
      async () => {
        await utimesStartedPromise;
        inReleasePhase = true;
        // 延迟 40ms 才放行心跳 utimes，若 finally 未等待 heartbeatPromise 就会抢跑在 utimes-end 之前 unlink
        setTimeout(() => releaseUtimes(), 40);
        return "done";
      },
      { heartbeatMs: 15 }
    );

    expect(await lockPromise).toBe("done");
    expect(utimesSpy).toHaveBeenCalled();
    expect(readInjected).toBe(true);
    expect(unlinkInjected).toBe(true);
    expect(events.indexOf("heartbeat:utimes-end")).toBeGreaterThan(-1);
    expect(events.indexOf("release:unlink-attempt")).toBeGreaterThan(events.indexOf("heartbeat:utimes-end"));
    expect(await fs.pathExists(lockPath)).toBe(false);
  });

  it("P1-2: createAvwIfMissing: false 在并发删空 .cranefilm/ 导致 open 抛 ENOENT 时安全降级执行而非报错", async () => {
    const root = await makeTempDir("avw-lock-p1-2-");
    const avwDir = path.join(root, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".review.lock");

    const realOpen = fsp.open.bind(fsp);
    let simulatedConcurrentRemove = false;
    vi.spyOn(fsp, "open").mockImplementation(async (filePath, flags, mode) => {
      if (!simulatedConcurrentRemove && String(filePath) === lockPath && flags === "wx") {
        simulatedConcurrentRemove = true;
        // 模拟另一进程刚刚把空 .cranefilm/ 目录删掉，导致本次 open 报 ENOENT
        await fsp.rmdir(avwDir);
        throw Object.assign(new Error("ENOENT: .cranefilm removed concurrently"), { code: "ENOENT" });
      }
      return realOpen(filePath, flags, mode);
    });

    const result = await withProjectFileLock(
      root,
      "review-queue",
      async () => "graceful-fallback",
      { createAvwIfMissing: false }
    );
    expect(simulatedConcurrentRemove).toBe(true);
    expect(result).toBe("graceful-fallback");
    expect(await fs.pathExists(avwDir)).toBe(false);
  });

  it("U-005: withProjectFileLock 拒绝符号链接/联结 projectRoot（含尾斜杠），不在外部目录创建 .cranefilm/", async () => {
    const base = await makeTempDir("avw-lock-u005-");
    const realTarget = path.join(base, "real-project");
    const linkProject = path.join(base, "linked-project");
    await fs.ensureDir(realTarget);
    await fs.symlink(realTarget, linkProject, process.platform === "win32" ? "junction" : "dir");

    for (const candidateRoot of [linkProject, linkProject + path.sep]) {
      for (const kind of ["project-write", "review-queue"] as const) {
        let called = false;
        await expect(
          withProjectFileLock(candidateRoot, kind, async () => {
            called = true;
            return "never";
          })
        ).rejects.toThrow(/non-symlink directory/iu);
        expect(called).toBe(false);
      }
      await expect(assertExistingNonSymlinkDirectory(candidateRoot, "Project root")).rejects.toBeInstanceOf(CliUserError);
      await expect(assertNonSymlinkDirectoryIfExists(candidateRoot, "Restore target")).rejects.toBeInstanceOf(CliUserError);
    }

    expect(await fs.pathExists(path.join(realTarget, ".cranefilm"))).toBe(false);

    // 尚不存在的新目录仍允许无锁放行（兼容 restore-media-backup --to <新目录>）
    const nonExistent = path.join(base, "brand-new-target");
    await expect(assertNonSymlinkDirectoryIfExists(nonExistent, "Restore target")).resolves.toBeUndefined();
    await expect(assertExistingNonSymlinkDirectory(nonExistent, "Project root")).rejects.toThrow(/does not exist/iu);
    const nonExistentResult = await withProjectFileLock(nonExistent, "project-write", async () => "new-dir-ok");
    expect(nonExistentResult).toBe("new-dir-ok");
    expect(await fs.pathExists(nonExistent)).toBe(false);

    // 普通文件作为根目录也必须拒绝，并保留既有 "must be a directory" 报错语义
    const regularFile = path.join(base, "not-a-dir.txt");
    await fs.writeFile(regularFile, "file", "utf8");
    await expect(withProjectFileLock(regularFile, "project-write", async () => "never")).rejects.toThrow(
      /must be a directory/iu
    );
    await expect(assertExistingNonSymlinkDirectory(regularFile, "Project root")).rejects.toThrow(
      /must be a directory/iu
    );
    await expect(assertNonSymlinkDirectoryIfExists(regularFile, "Restore target")).rejects.toThrow(
      /must be a directory/iu
    );
  });

  it("U-026: 带心跳锁在 PID 复用后超期自动回收，无心跳旧锁超 livePidStaleMs 回收，软链/目录 .recover 立即抛错", async () => {
    const root = await makeTempDir("avw-lock-u026-");
    const avwDir = path.join(root, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".write.lock");

    // 1) 带 heartbeatMs 的锁即使 isPidAlive 返回 true（模拟 PID 被复用），只要 mtime 超过 max(staleMs, heartbeatMs*6) 立即回收
    const staleDate = new Date(Date.now() - 40_000);
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        token: "reused-pid-zombie",
        level: 1,
        heartbeatMs: 5_000,
        createdAt: staleDate.toISOString()
      }),
      "utf8"
    );
    await fsp.utimes(lockPath, staleDate, staleDate);

    const recoveredHeartbeat = await withProjectFileLock(
      root,
      "project-write",
      async () => {
        const current = JSON.parse(await fsp.readFile(lockPath, "utf8")) as { heartbeatMs?: number };
        expect(typeof current.heartbeatMs).toBe("number");
        return "recovered-reused-pid";
      },
      { staleMs: 30_000, isPidAlive: () => true }
    );
    expect(recoveredHeartbeat).toBe("recovered-reused-pid");
    expect(await fs.pathExists(lockPath)).toBe(false);

    // 2) 不带 heartbeatMs 的旧锁超过 livePidStaleMs 后自动回收（而未超过时继续守护 A1-07 不抢占）
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        token: "legacy-reused-pid",
        createdAt: staleDate.toISOString()
      }),
      "utf8"
    );
    await fsp.utimes(lockPath, staleDate, staleDate);

    const recoveredLegacy = await withProjectFileLock(
      root,
      "project-write",
      async () => "recovered-legacy-cap",
      { livePidStaleMs: 1_000, isPidAlive: () => true }
    );
    expect(recoveredLegacy).toBe("recovered-legacy-cap");

    // 3) .write.lock.recover 变成目录（非普通文件）时立即快速抛错，不空转等 10 秒超时
    await fsp.writeFile(
      lockPath,
      JSON.stringify({ pid: 99999999, host: os.hostname(), token: "dead-holder", createdAt: staleDate.toISOString() }),
      "utf8"
    );
    await fsp.utimes(lockPath, staleDate, staleDate);
    const recoverDir = `${lockPath}.recover`;
    await fs.ensureDir(recoverDir);

    const startedAt = Date.now();
    await expect(
      withProjectFileLock(root, "project-write", async () => "never", {
        timeoutMs: 5_000,
        isPidAlive: () => false
      })
    ).rejects.toThrow(/恢复锁路径异常/u);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("U-147: 锁释放后租约立即失效，锁内遗留的未 await 回调绝不复用旧锁权或误报反序锁错", async () => {
    const root = await makeTempDir("avw-lock-u147-");
    const lockPath = path.join(root, PROJECT_WRITE_LOCK_REL_PATH);
    const events: string[] = [];

    // 1) Level 1 锁内派发脱离的回调：外层返回后租约失效，必须排队等待新持锁者并重新创建 .write.lock
    let triggerEscaped!: () => void;
    const escapedGate = new Promise<void>((resolve) => {
      triggerEscaped = resolve;
    });
    let escapedPromise!: Promise<void>;

    await withProjectFileLock(root, "project-write", async () => {
      expect(getHeldProjectFileLockLevels(root)).toEqual([1]);
      escapedPromise = escapedGate.then(async () => {
        expect(getHeldProjectFileLockLevels(root)).toEqual([]);
        await withProjectFileLock(root, "project-write", async () => {
          events.push("escaped:acquired");
          expect(getHeldProjectFileLockLevels(root)).toEqual([1]);
          expect(await fs.pathExists(lockPath)).toBe(true);
        });
      });
    });

    let releaseSecondHolder!: () => void;
    const secondHolderGate = new Promise<void>((resolve) => {
      releaseSecondHolder = resolve;
    });
    let secondHolderReady!: () => void;
    const secondReadyPromise = new Promise<void>((resolve) => {
      secondHolderReady = resolve;
    });

    const secondHolder = withProjectFileLock(root, "project-write", async () => {
      events.push("holder2:acquired");
      secondHolderReady();
      await secondHolderGate;
      events.push("holder2:releasing");
    });
    await secondReadyPromise;

    triggerEscaped();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events).toEqual(["holder2:acquired"]);

    releaseSecondHolder();
    await Promise.all([secondHolder, escapedPromise]);
    expect(events).toEqual(["holder2:acquired", "holder2:releasing", "escaped:acquired"]);
    expect(await fs.pathExists(lockPath)).toBe(false);

    // 2) Level 2 锁内派发脱离的回调：Level 2 释放后请求 Level 1 绝不误抛 LockOrderViolationError
    let triggerL2Escaped!: () => void;
    const l2Gate = new Promise<void>((resolve) => {
      triggerL2Escaped = resolve;
    });
    let l2EscapedPromise!: Promise<string>;

    await withProjectFileLock(
      root,
      "review-queue",
      async () => {
        expect(getHeldProjectFileLockLevels(root)).toEqual([2]);
        l2EscapedPromise = l2Gate.then(async () => {
          expect(getHeldProjectFileLockLevels(root)).toEqual([]);
          return withProjectFileLock(root, "project-write", async () => {
            expect(getHeldProjectFileLockLevels(root)).toEqual([1]);
            return "l1-after-l2-released-ok";
          });
        });
      },
      { createAvwIfMissing: false }
    );

    triggerL2Escaped();
    await expect(l2EscapedPromise).resolves.toBe("l1-after-l2-released-ok");
    expect(await fs.pathExists(lockPath)).toBe(false);
  });
});
