// B1-B 地基、原子写盘、项目锁、脱敏轮转与诊断包全链测试（零真实额度 / 零外呼）。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createRequestHandler } from "../src/service/main.js";
import {
  buildZipArchive,
  DIAGNOSTIC_ENTRY_NAMES,
  exportDiagnosticPack,
  formatDiagnosticFileName,
  previewDiagnosticPack,
  validateDiagnosticRedlines,
} from "../src/service/log/diagnostic-pack.js";
import {
  listRedactedSecrets,
  redactSecrets,
  registerRedactedSecret,
  unregisterRedactedSecret,
} from "../src/service/log/secret-redactor.js";
import {
  createSessionLog,
  DEFAULT_SESSION_LOG_BACKUPS,
  DEFAULT_SESSION_LOG_MAX_BYTES,
} from "../src/service/log/session-log.js";
import {
  AVW_DIR_NAME,
  avwDirPath,
  cacheAttachmentsDirPath,
  cacheCropsDirPath,
  cacheDirPath,
  cacheThumbnailsDirPath,
  conversationCatalogPath,
  conversationFilePath,
  generationBatchesPath,
  generationLedgerJsonlPath,
  generationLedgerMdPath,
  handledProposalsDirPath,
  hotExitDirPath,
  libtvDirPath,
  mediaReviewPath,
  MEMORY_PATH,
  memoryDirPath,
  pendingProposalsDirPath,
  projectLockPath,
  resolveAvwSafePath,
  sequencePath,
  sessionEventsPath,
  structureDraftPath,
  structureEditsBackupsDirPath,
  structureEditsDirPath,
  structureSnapshotDirPath,
  taskHistoryHiddenPath,
  tasksJsonlPath,
  tasksMdPath,
} from "../src/service/persist/avw-paths.js";
import { humanText } from "../src/service/persist/human-projection.js";
import { atomicWriteFile, AtomicWriteError } from "../src/service/project/atomic-write.js";
import { createProjectAt } from "../src/service/project/create-project.js";
import { openProject } from "../src/service/project/open-project.js";
import { acquireProjectLock } from "../src/service/project/project-lock.js";
import { isFormalDocumentPath } from "../src/service/project/project-documents.js";
import { createProjectSession } from "../src/service/project/session.js";
import { writeSequenceTable } from "../src/service/project/sequence-store.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { CONCURRENCY_DEFAULT, CONCURRENCY_MAX, CONCURRENCY_MIN, THEME_MODES } from "../src/service/settings/types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const registeredSecrets: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function collectFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

async function startTestServer(handler: RequestListener): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

afterEach(async () => {
  while (registeredSecrets.length > 0) {
    unregisterRedactedSecret(registeredSecrets.pop());
  }
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
    }
  }
});

describe("B1-B .cranefilm/ 单一隐藏目录与静态契约不变量", () => {
  it("集中解析所有 .cranefilm 运行期与第 2 波预留子路径并阻止越界段", () => {
    const root = path.resolve(makeTempDir("avw-paths-"));
    expect(AVW_DIR_NAME).toBe(".cranefilm");
    expect(MEMORY_PATH).toEqual([".cranefilm", "memory"]);
    expect(projectLockPath(root)).toBe(path.join(root, ".cranefilm", "project.lock"));
    expect(sequencePath(root)).toBe(path.join(root, ".cranefilm", "sequence.json"));
    expect(mediaReviewPath(root)).toBe(path.join(root, ".cranefilm", "media-review.json"));
    expect(tasksJsonlPath(root)).toBe(path.join(root, ".cranefilm", "tasks.jsonl"));
    expect(tasksMdPath(root)).toBe(path.join(root, ".cranefilm", "tasks.md"));
    expect(generationBatchesPath(root)).toBe(path.join(root, ".cranefilm", "generation-batches.jsonl"));
    expect(generationLedgerJsonlPath(root)).toBe(path.join(root, ".cranefilm", "generation-ledger.jsonl"));
    expect(generationLedgerMdPath(root)).toBe(path.join(root, ".cranefilm", "generation-ledger.md"));
    expect(taskHistoryHiddenPath(root)).toBe(path.join(root, ".cranefilm", "task-history-hidden.jsonl"));
    expect(sessionEventsPath(root)).toBe(path.join(root, ".cranefilm", "session-events.jsonl"));
    expect(conversationCatalogPath(root)).toBe(path.join(root, ".cranefilm", "conversations", "catalog.json"));
    expect(conversationFilePath(root, "conv-1")).toBe(path.join(root, ".cranefilm", "conversations", "conv-1.json"));
    expect(pendingProposalsDirPath(root)).toBe(path.join(root, ".cranefilm", "proposals", "pending"));
    expect(handledProposalsDirPath(root)).toBe(path.join(root, ".cranefilm", "proposals", "handled"));
    expect(structureSnapshotDirPath(root, "snap-1")).toBe(path.join(root, ".cranefilm", "snapshots", "structure", "snap-1"));
    expect(structureEditsDirPath(root)).toBe(path.join(root, ".cranefilm", "snapshots", "structure-edits"));
    expect(structureEditsBackupsDirPath(root)).toBe(path.join(root, ".cranefilm", "snapshots", "structure-edits", "backups"));
    expect(structureDraftPath(root)).toBe(path.join(root, ".cranefilm", "snapshots", "structure-draft.json"));
    expect(hotExitDirPath(root)).toBe(path.join(root, ".cranefilm", "snapshots", "hot-exit"));
    expect(memoryDirPath(root)).toBe(path.join(root, ".cranefilm", "memory"));
    expect(libtvDirPath(root, "canvas-a")).toBe(path.join(root, ".cranefilm", "libtv", "canvas-a"));
    expect(cacheDirPath(root)).toBe(path.join(root, ".cranefilm", "cache"));
    expect(cacheAttachmentsDirPath(root, "a.png")).toBe(path.join(root, ".cranefilm", "cache", "attachments", "a.png"));
    expect(cacheThumbnailsDirPath(root, "t.webp")).toBe(path.join(root, ".cranefilm", "cache", "thumbnails", "t.webp"));
    expect(cacheCropsDirPath(root, "c.png")).toBe(path.join(root, ".cranefilm", "cache", "crops", "c.png"));

    expect(() => resolveAvwSafePath(root, "..")).toThrow();
    expect(() => resolveAvwSafePath(root, "a/b")).toThrow();
    expect(() => resolveAvwSafePath(root, "C:secret")).toThrow();
    expect(isFormalDocumentPath(".cranefilm/tasks.md")).toBe(false);
    expect(isFormalDocumentPath("01_概念策划/剧本.md")).toBe(true);
  });

  it("src/ 与 electron/ 实现零旧运行目录残留且移除 audio/border-left", () => {
    const desktopRoot = path.resolve(import.meta.dirname, "..");
    const legacyDirToken = ["桌面", "智能体"].join("");
    const files = [
      ...collectFilesRecursive(path.join(desktopRoot, "src")),
      ...collectFilesRecursive(path.join(desktopRoot, "electron")),
    ];
    for (const file of files) {
      const rel = path.relative(desktopRoot, file).replaceAll("\\", "/");
      // F-P1-50：open-project.ts 需只读探测并拒绝 V5 遗留旧目录；U-096 已将其报错文案本地化至 5 个语言目录，豁免对应目录
      if (rel === "src/service/project/open-project.ts" || rel.startsWith("src/shared/i18n/catalogs/")) continue;
      const content = readFileSync(file, "utf8");
      expect(content, `${rel} 不应残留旧运行目录名`).not.toContain(legacyDirToken);
    }

    const routerContent = readFileSync(path.join(desktopRoot, "src", "ui", "lib", "router.ts"), "utf8");
    expect(routerContent).not.toContain('"audio"');
    expect(routerContent).not.toContain("border-l-");
  });
});

describe("B1-B 统一原子写盘与媒体魔数校验", () => {
  it("支持 5 类媒体容器魔数检验并拒绝空文件、错头与中断写入且不残余 .tmp", async () => {
    const dir = makeTempDir("avw-atomic-");
    const validHeads: Array<{ kind: "png" | "jpeg" | "webp" | "gif" | "mp4"; bytes: Buffer }> = [
      { kind: "png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]) },
      { kind: "jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]) },
      { kind: "webp", bytes: Buffer.from("RIFF\x24\x00\x00\x00WEBP", "latin1") },
      { kind: "gif", bytes: Buffer.from("GIF89a\x01\x00\x01\x00", "latin1") },
      { kind: "mp4", bytes: Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00", "latin1") },
    ];
    for (const { kind, bytes } of validHeads) {
      const target = path.join(dir, `valid.${kind}`);
      await atomicWriteFile(target, bytes, { allowedRoot: dir, mediaKind: kind });
      expect(readFileSync(target)).toEqual(bytes);
    }

    const emptyErr = await atomicWriteFile(path.join(dir, "empty.png"), Buffer.alloc(0), {
      allowedRoot: dir,
      mediaKind: "png",
    }).catch((error: unknown) => error);
    expect(emptyErr).toBeInstanceOf(AtomicWriteError);
    expect(emptyErr).toMatchObject({ code: "empty-media" });
    await expect(
      atomicWriteFile(path.join(dir, "bad.png"), Buffer.from("not-a-png", "utf8"), {
        allowedRoot: dir,
        mediaKind: "png",
      }),
    ).rejects.toMatchObject({ code: "invalid-media-header" });
    await expect(
      atomicWriteFile(path.join(dir, "bad.mp4"), Buffer.from("00001234badbox", "utf8"), {
        allowedRoot: dir,
        mediaKind: "mp4",
      }),
    ).rejects.toMatchObject({ code: "invalid-media-header" });

    const escapeDir = makeTempDir("avw-outside-");
    await expect(
      atomicWriteFile(path.join(escapeDir, "escape.txt"), "hello", { allowedRoot: dir }),
    ).rejects.toMatchObject({ code: "symlink-unsafe" });

    const abortTarget = path.join(dir, "abort-preserve.txt");
    await atomicWriteFile(abortTarget, "original", { allowedRoot: dir });
    const controller = new AbortController();
    await expect(
      atomicWriteFile(abortTarget, "updated", {
        allowedRoot: dir,
        signal: controller.signal,
        beforeRename: async () => {
          controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: "chat-cancelled" });
    expect(readFileSync(abortTarget, "utf8")).toBe("original");

    const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });
});

describe("B1-B .cranefilm/project.lock 互斥、坏锁接管、HTTP 409 与打开零写入", () => {
  it("独立只读打开和失败路径绝不建 .cranefilm/；锁生命周期管理与释放清理", async () => {
    const fixture = await createHealthCheckFixture("lock");
    fixtures.push(fixture);
    rmSync(avwDirPath(fixture.projectRoot), { recursive: true, force: true });

    await openProject(fixture.projectRoot);
    expect(existsSync(avwDirPath(fixture.projectRoot))).toBe(false);

    const first = await acquireProjectLock(fixture.projectRoot, { heartbeatMs: 0, instanceId: "inst-a", pid: process.pid });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("first lock failed");
    expect(existsSync(projectLockPath(fixture.projectRoot))).toBe(true);

    const active = await acquireProjectLock(fixture.projectRoot, {
      heartbeatMs: 0,
      instanceId: "inst-b",
      pid: process.pid + 1000,
      isPidAlive: () => true,
    });
    expect(active).toMatchObject({ ok: false, status: "active-lock" });

    await first.handle.release();
    expect(existsSync(projectLockPath(fixture.projectRoot))).toBe(false);
    expect(existsSync(avwDirPath(fixture.projectRoot))).toBe(false);

    // 过期心跳或已亡进程视为 stale-lock，仅当 takeoverStaleLock=true 时允许原子接管。
    let fakeNow = Date.parse("2026-12-08T10:00:00.000Z");
    const staleOrigin = await acquireProjectLock(fixture.projectRoot, {
      heartbeatMs: 0,
      instanceId: "dead-inst",
      now: () => fakeNow,
      isPidAlive: () => true,
    });
    expect(staleOrigin.ok).toBe(true);

    fakeNow += 31_000;
    const blockedStale = await acquireProjectLock(fixture.projectRoot, {
      heartbeatMs: 0,
      instanceId: "new-inst",
      now: () => fakeNow,
      isPidAlive: () => true,
    });
    expect(blockedStale).toMatchObject({ ok: false, status: "stale-lock" });

    const takenOver = await acquireProjectLock(fixture.projectRoot, {
      heartbeatMs: 0,
      instanceId: "new-inst",
      now: () => fakeNow,
      takeoverStaleLock: true,
      isPidAlive: () => true,
    });
    expect(takenOver.ok).toBe(true);
    if (takenOver.ok) {
      expect(takenOver.handle.record.instanceId).toBe("new-inst");
      await takenOver.handle.release();
    }
  });

  it("HTTP open 碰撞活动锁/失效锁返回 409，接管成功且失败目录 0 写入；check-recent 批量零写入", async () => {
    const fixture = await createHealthCheckFixture("http-lock");
    fixtures.push(fixture);
    const badDir = makeTempDir("avw-bad-dir-");
    writeFileSync(path.join(badDir, "notes.txt"), "plain file", "utf8");

    const session1 = createProjectSession();
    const srv1 = await startTestServer(createRequestHandler({ token: "test-tok-1", allowedOrigins: [] }, session1));
    const session2 = createProjectSession();
    const srv2 = await startTestServer(createRequestHandler({ token: "test-tok-2", allowedOrigins: [] }, session2));

    try {
      // 错误目录打开失败，绝不生成 .cranefilm/
      const badOpen = await fetch(`${srv1.base}/api/project/open`, {
        method: "POST",
        headers: { authorization: "Bearer test-tok-1", "content-type": "application/json" },
        body: JSON.stringify({ path: badDir }),
      });
      expect(badOpen.status).toBe(200);
      expect(await badOpen.json()).toMatchObject({ ok: false, error: { code: "not-a-project" } });
      expect(existsSync(avwDirPath(badDir))).toBe(false);

      // 会话 1 打开成功并持锁
      const open1 = await fetch(`${srv1.base}/api/project/open`, {
        method: "POST",
        headers: { authorization: "Bearer test-tok-1", "content-type": "application/json" },
        body: JSON.stringify({ path: fixture.projectRoot }),
      });
      expect(open1.status).toBe(200);
      expect(await open1.json()).toMatchObject({ ok: true });
      expect(existsSync(projectLockPath(fixture.projectRoot))).toBe(true);

      // 会话 2 试图打开同一项目 -> 409 project-locked-active
      const conflict = await fetch(`${srv2.base}/api/project/open`, {
        method: "POST",
        headers: { authorization: "Bearer test-tok-2", "content-type": "application/json" },
        body: JSON.stringify({ path: fixture.projectRoot }),
      });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ ok: false, error: { code: "project-locked-active" } });

      // 会话 1 关闭释放锁，改种 40 秒旧锁再验证 project-locked-stale -> takeoverStaleLock=true
      await session1.close();
      expect(existsSync(projectLockPath(fixture.projectRoot))).toBe(false);

      const staleAt = new Date(Date.now() - 40_000).toISOString();
      mkdirSync(avwDirPath(fixture.projectRoot), { recursive: true });
      writeFileSync(
        projectLockPath(fixture.projectRoot),
        JSON.stringify({
          schemaVersion: 1,
          pid: 999999,
          hostname: "stale-host",
          instanceId: "dead-runner",
          startedAt: staleAt,
          heartbeatAt: staleAt,
        }),
        "utf8",
      );

      const staleRes = await fetch(`${srv2.base}/api/project/open`, {
        method: "POST",
        headers: { authorization: "Bearer test-tok-2", "content-type": "application/json" },
        body: JSON.stringify({ path: fixture.projectRoot }),
      });
      expect(staleRes.status).toBe(409);
      expect(await staleRes.json()).toMatchObject({ ok: false, error: { code: "project-locked-stale" } });

      const takeoverRes = await fetch(`${srv2.base}/api/project/open`, {
        method: "POST",
        headers: { authorization: "Bearer test-tok-2", "content-type": "application/json" },
        body: JSON.stringify({ path: fixture.projectRoot, takeoverStaleLock: true }),
      });
      expect(takeoverRes.status).toBe(200);
      expect(await takeoverRes.json()).toMatchObject({ ok: true });

      // 批量只读检查最近项目
      const checkFixture = await createHealthCheckFixture("check-recent");
      fixtures.push(checkFixture);
      rmSync(avwDirPath(checkFixture.projectRoot), { recursive: true, force: true });
      const checkRes = await fetch(`${srv2.base}/api/project/check-recent`, {
        method: "POST",
        headers: { authorization: "Bearer test-tok-2", "content-type": "application/json" },
        body: JSON.stringify({
          paths: [checkFixture.projectRoot, badDir, path.join(badDir, "missing-folder")],
        }),
      });
      expect(checkRes.status).toBe(200);
      const checkJson = (await checkRes.json()) as { ok: boolean; data: { items: Array<{ status: string }> } };
      expect(checkJson.ok).toBe(true);
      expect(checkJson.data.items.map((item) => item.status)).toEqual(["ok", "not-a-project", "project-not-found"]);
      expect(existsSync(avwDirPath(checkFixture.projectRoot))).toBe(false);
    } finally {
      await session1.close();
      await session2.close();
      await srv1.close();
      await srv2.close();
    }
  });
});

describe("B1-B 新建项目起步方式、全局值级脱敏、10MB 轮转与诊断包 5 红线", () => {
  it("支持 idea / outline / script 3 种起步模式并写入初始剧本", async () => {
    const baseDir = makeTempDir("avw-create-modes-");
    for (const starterMode of ["idea", "outline", "script"] as const) {
      const target = path.join(baseDir, `proj-${starterMode}`);
      mkdirSync(target, { recursive: true });
      const created = await createProjectAt({
        path: target,
        starterMode,
        ...(starterMode === "script" ? { initialScript: "第一场：雨夜工坊。\n人物小满推门而入。" } : {}),
      });
      expect(created.projectRoot).toBe(target);
      const opened = await openProject(target);
      expect(opened.projectName).toBe(`proj-${starterMode}`);
      if (starterMode === "script") {
        const scriptBody = readFileSync(path.join(target, "01_概念策划", "剧本.md"), "utf8");
        expect(scriptBody).toContain("第一场：雨夜工坊");
      }
    }
  });

  it("日志 10MB 轮转常量与滚动轮转 + 全局密钥黑名单值级脱敏", async () => {
    expect(DEFAULT_SESSION_LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_SESSION_LOG_BACKUPS).toBe(3);

    const dynamicSecret = ["tok", "live", "redacted", "987654321"].join("-");
    registerRedactedSecret(dynamicSecret);
    registeredSecrets.push(dynamicSecret);
    expect(listRedactedSecrets()).toContain(dynamicSecret);

    const fakeWinPath = ["C:", "Users", "example", "secret.txt"].join("\\");
    expect(humanText(`fail ${dynamicSecret} at ${fakeWinPath}`)).not.toContain(dynamicSecret);
    expect(humanText(`fail ${dynamicSecret} at ${fakeWinPath}`)).not.toContain("example");
    expect(redactSecrets(`val=${dynamicSecret}`)).toBe("val=[凭据已隐藏]");

    const dir = makeTempDir("avw-log-rotate-");
    const log = createSessionLog(dir, { maxBytes: 420, backups: 3 });
    for (let i = 0; i < 12; i += 1) {
      log.emit({
        type: "ask.requested",
        askId: `ask-${i}`,
        question: `round-${i} leak=${dynamicSecret}`,
      });
    }
    await log.flush();

    expect(existsSync(log.filePath)).toBe(true);
    expect(existsSync(`${log.filePath}.1`)).toBe(true);
    const activeRaw = readFileSync(log.filePath, "utf8");
    expect(activeRaw).not.toContain(dynamicSecret);
  });

  it("诊断包 4 份摘要、5 条隐私红线拦截与独立目录 ZIP 导出", async () => {
    const fixture = await createHealthCheckFixture("diag");
    fixtures.push(fixture);
    const settingsDir = makeTempDir("avw-settings-diag-");
    const logsDir = makeTempDir("avw-logs-diag-");

    const sampleKey = ["sk", "sample", "key", "abcdefgh1234"].join("-");
    registerRedactedSecret(sampleKey);
    registeredSecrets.push(sampleKey);
    const fakePath = ["D:", "Users", "example", "logs.txt"].join("\\");
    writeFileSync(
      path.join(logsDir, "application.jsonl"),
      `${JSON.stringify({ at: "2026-12-08T10:00:00.000Z", level: "info", event: "boot", msg: `secret=${sampleKey} dir=${fakePath}` })}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(logsDir, "last-incident.json"),
      JSON.stringify({ at: "2026-12-08T09:59:00.000Z", kind: "uncaught", recoverable: true, message: `crash at ${fakePath}` }),
      "utf8",
    );

    const runtime = createSettingsRuntime({ directory: settingsDir });
    await runtime.save({ themeMode: "dark" });
    const session = createProjectSession({ settings: runtime });
    const srv = await startTestServer(
      createRequestHandler(
        { token: "diag-token-1", allowedOrigins: [] },
        session,
        { logsDirectory: logsDir, servicePort: 45678 },
      ),
    );

    try {
      await session.openProject(fixture.projectRoot);
      const prevRes = await fetch(`${srv.base}/api/diagnostics/preview`, {
        headers: { authorization: "Bearer diag-token-1" },
      });
      expect(prevRes.status).toBe(200);
      const prevBody = (await prevRes.json()) as {
        ok: boolean;
        data: { entries: Array<{ name: string; preview: string }>; checks: Array<{ id: string; passed: boolean }> };
      };
      expect(prevBody.ok).toBe(true);
      expect(prevBody.data.entries.map((e) => e.name)).toEqual([...DIAGNOSTIC_ENTRY_NAMES]);
      expect(prevBody.data.checks.map((c) => c.id)).toEqual([
        "no-plaintext-secrets",
        "no-local-paths",
        "no-raw-creative-or-chat-text",
        "no-project-file-contents",
        "bounded-size",
      ]);
      expect(prevBody.data.checks.every((c) => c.passed)).toBe(true);
      const joined = prevBody.data.entries.map((e) => e.preview).join("\n");
      expect(joined).not.toContain(sampleKey);
      expect(joined).not.toContain("example");

      // 校验红线拦截能力
      const leaky = [
        { name: DIAGNOSTIC_ENTRY_NAMES[0], content: `${JSON.stringify({ prompt: "secret script text", leaked: sampleKey, p: fakePath })}\n` },
        { name: DIAGNOSTIC_ENTRY_NAMES[1], content: "{}" },
        { name: DIAGNOSTIC_ENTRY_NAMES[2], content: "{}" },
      ] as Array<{ name: (typeof DIAGNOSTIC_ENTRY_NAMES)[number]; content: string }>;
      const badChecks = validateDiagnosticRedlines(leaky);
      expect(badChecks.find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
      expect(badChecks.find((c) => c.id === "no-local-paths")?.passed).toBe(false);
      expect(badChecks.find((c) => c.id === "no-raw-creative-or-chat-text")?.passed).toBe(false);
      expect(badChecks.find((c) => c.id === "no-project-file-contents")?.passed).toBe(false);

      // 禁止写回创作项目目录
      const unsafeExport = await exportDiagnosticPack({
        settingsDirectory: path.join(fixture.projectRoot, "inside"),
        projectRoot: fixture.projectRoot,
        logsDirectory: logsDir,
      });
      expect(unsafeExport).toMatchObject({ ok: false, error: { code: "diagnostic-path-unsafe" } });

      // 导出标准 PKZIP
      const expRes = await fetch(`${srv.base}/api/diagnostics/export`, {
        method: "POST",
        headers: { authorization: "Bearer diag-token-1", "content-type": "application/json" },
        body: "{}",
      });
      expect(expRes.status).toBe(200);
      const expBody = (await expRes.json()) as {
        ok: boolean;
        data: { fileName: string; path: string; directory: string; sizeBytes: number };
      };
      expect(expBody.ok).toBe(true);
      expect(expBody.data.fileName).toMatch(/^avw-diagnostic-\d{8}-\d{4}\.zip$/u);
      expect(expBody.data.directory).toBe(path.join(settingsDir, "diagnostics"));
      const zipBytes = readFileSync(expBody.data.path);
      expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50);
      for (const name of DIAGNOSTIC_ENTRY_NAMES) {
        expect(zipBytes.includes(Buffer.from(name, "utf8"))).toBe(true);
      }

      // Preview 不写 ZIP
      const standaloneZip = buildZipArchive([{ name: "test.txt", content: "ok" }]);
      expect(standaloneZip.readUInt32LE(0)).toBe(0x04034b50);
      expect(formatDiagnosticFileName(new Date(2026, 0, 2, 3, 4))).toBe("avw-diagnostic-20260102-0304.zip");
      const previewOnly = await previewDiagnosticPack({ settingsDirectory: null, logsDirectory: null });
      expect(previewOnly.ok).toBe(true);
    } finally {
      await session.close();
      await srv.close();
    }
  });
});

describe("B1-B 设置默认值、主题默认值与 readonly 只读拦截", () => {
  it("CONCURRENCY 默认 2 上限 6，themeMode 默认 dark", async () => {
    expect(CONCURRENCY_MIN).toBe(1);
    expect(CONCURRENCY_DEFAULT).toBe(2);
    expect(CONCURRENCY_MAX).toBe(6);
    expect(THEME_MODES).toEqual(["dark", "light", "system"]);

    const dir = makeTempDir("avw-settings-defaults-");
    const runtime = createSettingsRuntime({ directory: dir });
    const view = await runtime.load();
    expect(runtime.generationConcurrency()).toBe(2);
    expect(view.externalFfmpegPath).toBeNull();
    expect(view.defaultWorkspaceDir).toBeNull();
    expect(view.themeMode).toBe("dark");
    expect(view.writeMode.value).toBe("approval");
  });

  it("writeMode=readonly 阻断项目写入操作（对话写提案/顺序表/导出）且项目零改动", async () => {
    const fixture = await createHealthCheckFixture("readonly-mode");
    fixtures.push(fixture);
    const settingsDir = makeTempDir("avw-readonly-settings-");
    const runtime = createSettingsRuntime({ directory: settingsDir });
    await runtime.save({ writeMode: "readonly" });

    const session = createProjectSession({ settings: runtime });
    const srv = await startTestServer(createRequestHandler({ token: "ro-token", allowedOrigins: [] }, session));

    try {
      await session.openProject(fixture.projectRoot);
      const seqPut = await fetch(`${srv.base}/api/sequence`, {
        method: "PUT",
        headers: { authorization: "Bearer ro-token", "content-type": "application/json" },
        body: JSON.stringify({ expectedSequenceFingerprint: null, segments: [{ shotId: "shot-001", storyboardIds: [] }] }),
      });
      expect(await seqPut.json()).toMatchObject({ ok: false, error: { code: "write-mode-readonly" } });
      expect(existsSync(sequencePath(fixture.projectRoot))).toBe(false);

      const exportRes = await fetch(`${srv.base}/api/export`, {
        method: "POST",
        headers: { authorization: "Bearer ro-token", "content-type": "application/json" },
        body: JSON.stringify({ sequenceFingerprint: "0".repeat(64) }),
      });
      expect(await exportRes.json()).toMatchObject({ ok: false, error: { code: "write-mode-readonly" } });

      // 即使已有正式顺序表文件，readonly 下也不允许写入
      await writeSequenceTable(fixture.projectRoot, { segments: [] });
      const seqPut2 = await fetch(`${srv.base}/api/sequence`, {
        method: "PUT",
        headers: { authorization: "Bearer ro-token", "content-type": "application/json" },
        body: JSON.stringify({ expectedSequenceFingerprint: null, segments: [{ shotId: "shot-001", storyboardIds: [] }] }),
      });
      expect(await seqPut2.json()).toMatchObject({ ok: false, error: { code: "write-mode-readonly" } });
    } finally {
      await session.close();
      await srv.close();
    }
  });
});
