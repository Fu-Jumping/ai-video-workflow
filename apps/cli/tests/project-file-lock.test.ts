import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { afterEach, describe, expect, it } from "vitest";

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
    const avwDir = path.join(root, ".avw");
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
    const avwDir = path.join(root, ".avw");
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

  it("释放后零 .write.lock 残留，并清理本次临时新建的空 .avw/ 目录", async () => {
    const root = await makeTempDir("avw-lock-clean-");
    const avwDir = path.join(root, ".avw");
    expect(await fs.pathExists(avwDir)).toBe(false);

    await withProjectFileLock(root, "project-write", async () => {
      expect(await fs.pathExists(path.join(avwDir, ".write.lock"))).toBe(true);
    });
    // .avw/ 本来不存在且回调未写入其他文件，释放后整个空 .avw/ 被清理
    expect(await fs.pathExists(avwDir)).toBe(false);

    // 若 .avw/ 原本已有其他文件，释放后仅移除 .write.lock，保留原有文件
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
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  start_from: script\n",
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
});
