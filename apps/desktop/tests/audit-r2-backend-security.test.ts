import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProject } from "cranefilm/lib/init";
import { ALLOWED_MEDIA_MIME_TYPES } from "../electron/media-protocol.js";
import { createNdjsonLineFeed } from "../electron/ndjson-line-feed.js";
import { createRuntimeLog } from "../electron/runtime-log.js";
import { renderFcp7Xml } from "../src/service/export/fcp7xml.js";
import { renderOtioTimeline } from "../src/service/export/otio.js";
import {
  CorruptDreaminaBindingsError,
  dreaminaBindingsPath,
  unbindDreaminaCanvas,
} from "../src/service/extensions/dreamina-bindings.js";
import {
  classifyDreaminaExitCode,
  createDreaminaCliRunner,
} from "../src/service/extensions/dreamina-cli-runner.js";
import { createGenerationExtensionRegistry } from "../src/service/extensions/extension-registry.js";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { redactValue } from "../src/service/log/session-log.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import {
  assertSafeAvwSegment,
  cacheAttachmentsDirPath,
  libtvAssetCachePath,
  referencesIndexPath,
} from "../src/service/persist/avw-paths.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import { acquireProjectLock } from "../src/service/project/project-lock.js";
import { createProjectSession } from "../src/service/project/session.js";
import { decodeJpegPixels } from "../src/service/publish/image-codecs.js";
import { scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import {
  CorruptAssetCacheError,
  recordUploadedAssetCache,
} from "../src/service/references/asset-cache.js";
import { previewFreeformOrder } from "../src/service/references/freeform-gen.js";
import {
  cleanOrphanReferences,
  importReferenceAsset,
  isSafeProjectFilePresent,
  promoteAttachmentToLibrary,
} from "../src/service/references/library.js";
import {
  relinkMissingReferencesFromFolder,
  relinkSingleReference,
} from "../src/service/references/relink.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import {
  submitAiGenerationGate,
  type AiGateHost,
} from "../src/service/tasks/ai-generation-gate.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { validateExportMediaFileName } from "../src/service/tasks/export.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "avw-audit-r2-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProject(prefix = "avw-audit-r2-proj-"): Promise<string> {
  const targetRoot = await makeTempDir(prefix);
  return createProject({
    targetRoot,
    projectName: "AuditTest",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
}

function makeFakeMp4(): Buffer {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32BE(24, 0);
  buf.write("ftypisom", 4, "ascii");
  return buf;
}

async function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir" | "junction"): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

async function startServiceFor(projectRoot: string, settingsPatch?: Record<string, unknown>) {
  const settingsDir = await makeTempDir("avw-audit-r2-settings-");
  const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
  if (settingsPatch) {
    await settings.save(settingsPatch as never);
  }
  const session = createProjectSession({ settings });
  const opened = await session.openProject(projectRoot);
  if (!opened.ok) throw new Error(`openProject failed: ${opened.error.message}`);
  const token = "audit-r2-test-token";
  const access: AccessConfig = { token, allowedOrigins: [] };
  const handler = createRequestHandler(access, session, { logsDirectory: settingsDir });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("server address invalid");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    session,
    settings,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  };
}

describe("Track B Round-2 后端安全与稳健性回归", () => {
  it("B1 P0: symlink escapes blocked in isSafeProjectFilePresent, promoteAttachmentToLibrary, cleanOrphanReferences, and cover upload", async () => {
    const projectRoot = await makeProject("avw-audit-p0-");
    const outsideDir = await makeTempDir("avw-audit-outside-");
    const outsidePng = path.join(outsideDir, "secret.png");
    const png = buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]);
    await writeFile(outsidePng, png);

    const refsDir = path.join(projectRoot, "assets", "library", "references");
    await mkdir(refsDir, { recursive: true });
    const symlinkFile = path.join(refsDir, "escape.png");
    const createdFileLink = await tryCreateSymlink(outsidePng, symlinkFile, "file");
    if (createdFileLink) {
      expect((await isSafeProjectFilePresent(projectRoot, "assets/library/references/escape.png")).present).toBe(false);
      const cleaned = await cleanOrphanReferences(projectRoot, { confirmed: true });
      expect(cleaned.ok).toBe(true);
      expect(existsSync(outsidePng)).toBe(true);
    }

    const attachDir = cacheAttachmentsDirPath(projectRoot);
    await mkdir(attachDir, { recursive: true });
    // Exact directory itself (relToCache === "") must be rejected
    const promoteDir = await promoteAttachmentToLibrary(projectRoot, {
      attachmentRelativePath: ".cranefilm/cache/attachments",
    });
    expect(promoteDir.ok).toBe(false);
    if (!promoteDir.ok) expect(promoteDir.code).toBe("path-unsafe");

    const attachLink = path.join(attachDir, "link.png");
    if (await tryCreateSymlink(outsidePng, attachLink, "file")) {
      const promoted = await promoteAttachmentToLibrary(projectRoot, {
        attachmentRelativePath: ".cranefilm/cache/attachments/link.png",
      });
      expect(promoted.ok).toBe(false);
      if (!promoted.ok) expect(promoted.code).toBe("path-unsafe");
    }

    const publishDir = path.join(projectRoot, "07_发布物料");
    await mkdir(publishDir, { recursive: true });
    const coverLink = path.join(publishDir, "封面素材");
    const createdDirLink = await tryCreateSymlink(outsideDir, coverLink, process.platform === "win32" ? "junction" : "dir");
    const svc = await startServiceFor(projectRoot);
    if (createdDirLink) {
      const res = await fetch(`${svc.baseUrl}/api/publish/cover/upload`, {
        method: "POST",
        headers: svc.headers,
        body: JSON.stringify({ bytesBase64: png.toString("base64"), fileName: "test.png" }),
      });
      const json = (await res.json()) as { ok: boolean; error?: { code: string } };
      expect(json.ok).toBe(false);
    }
    await svc.session.close().catch(() => undefined);
  });

  it("B2 relink: rejects mediaKind mismatch, strips trailing hash suffix, derives batch ext, rejects device prefix", async () => {
    const projectRoot = await makeProject("avw-audit-relink-");
    const png = buildValidMockPngBuffer(8, 8, [50, 100, 150, 255]);
    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: png.toString("base64"),
      fileName: "hero.png",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    // Image -> MP4 conversion must be rejected
    const mp4Attempt = await relinkSingleReference(projectRoot, {
      referenceId: imported.item.id,
      bytesBase64: makeFakeMp4().toString("base64"),
      fileName: "fake.mp4",
    });
    expect(mp4Attempt.ok).toBe(false);
    if (!mp4Attempt.ok) expect(mp4Attempt.code).toBe("invalid-media-format");

    // Device prefix rejected
    const devRes = await relinkSingleReference(projectRoot, {
      referenceId: imported.item.id,
      sourceFilePath: "\\\\.\\CON",
    });
    expect(devRes.ok).toBe(false);

    // Strip trailing _[0-9a-f]{6} before appending
    const png2 = buildValidMockPngBuffer(8, 8, [200, 10, 10, 255]);
    const relink1 = await relinkSingleReference(projectRoot, {
      referenceId: imported.item.id,
      bytesBase64: png2.toString("base64"),
      fileName: "hero2.png",
    });
    expect(relink1.ok).toBe(true);
    if (!relink1.ok) return;
    const relink2 = await relinkSingleReference(projectRoot, {
      referenceId: imported.item.id,
      bytesBase64: png.toString("base64"),
      fileName: "hero3.png",
    });
    expect(relink2.ok).toBe(true);
    if (relink2.ok) {
      expect(relink2.item.relativePath).not.toMatch(/_[0-9a-f]{6}_[0-9a-f]{6}\./iu);
    }

    // Batch relink derives output extension from actual container (PNG file matching JPEG record -> .png)
    const idxRaw = JSON.parse(await readFile(referencesIndexPath(projectRoot), "utf8")) as {
      items: Array<{ id: string; relativePath: string; fileName: string; sha256: string }>;
    };
    const item = idxRaw.items[0]!;
    await rm(path.join(projectRoot, item.relativePath), { force: true });
    item.relativePath = "assets/library/references/stale_name.jpg";
    item.fileName = "renamed.png";
    item.sha256 = createHash("sha256").update(png).digest("hex");
    await writeFile(referencesIndexPath(projectRoot), JSON.stringify(idxRaw, null, 2), "utf8");

    const srcFolder = await makeTempDir("avw-audit-relink-dir-");
    await writeFile(path.join(srcFolder, "renamed.png"), png);
    const batch = await relinkMissingReferencesFromFolder(projectRoot, srcFolder);
    expect(batch.ok).toBe(true);
    const afterIdx = JSON.parse(await readFile(referencesIndexPath(projectRoot), "utf8")) as {
      items: Array<{ relativePath: string }>;
    };
    expect(afterIdx.items[0]!.relativePath.endsWith(".png")).toBe(true);
  });

  it("B2 dreamina-cli-runner: fails closed on null envelope, invalid profile, and truncated stdout", async () => {
    expect(classifyDreaminaExitCode(0, null)).toBe("error");
    expect(classifyDreaminaExitCode(0, { ok: true, data: {} })).toBe("ok");

    const badProfileRunner = createDreaminaCliRunner({
      getCliPath: () => process.execPath,
      getProfile: () => "bad profile;rm -rf /",
    });
    const badProfileRes = await badProfileRunner.authAccount();
    expect(badProfileRes.ok).toBe(false);
    expect(badProfileRes.exitKind).toBe("invalid-input");
    expect(badProfileRes.errorCode).toBe("dreamina-cli-profile-invalid");

    const dir = await makeTempDir("avw-audit-cli-");
    const scriptPath = path.join(dir, "huge-stdout.mjs");
    await writeFile(
      scriptPath,
      'process.stdout.write("x".repeat(8 * 1024 * 1024 + 1024));\n',
      "utf8",
    );
    const runner = createDreaminaCliRunner({ getCliPath: () => scriptPath, allowNodeStubScripts: true });
    const truncRes = await runner.version();
    expect(truncRes.ok).toBe(false);
    expect(truncRes.exitKind).toBe("incomplete");
    expect(truncRes.errorCode).toBe("dreamina-stdout-truncated");
  });

  it("B2 proposal-store & B3 project-lock: concurrent save allocates distinct IDs; stale takeover allows single winner", async () => {
    const projectRoot = await makeProject("avw-audit-conc-");
    const storeA = createFileProposalStore(projectRoot);
    const storeB = createFileProposalStore(projectRoot);
    const draft = {
      origin: { userMessage: "改一下标题", agentRestatement: "修改标题" },
      targets: [
        {
          relPath: "01_概念策划/故事内核.md",
          anchor: { oldText: "故事内核" },
          newText: "新故事内核",
          reason: "test",
          baselineSha256: "a".repeat(64),
        },
      ],
      requirements: { original: [], newGoal: "测试", candidateKeeps: [], conflicts: [] },
    };
    const [p1, p2] = await Promise.all([storeA.save(draft), storeB.save(draft)]);
    expect(p1.id).not.toBe(p2.id);

    const avwDir = path.join(projectRoot, ".cranefilm");
    await mkdir(avwDir, { recursive: true });
    await writeFile(
      path.join(avwDir, "project.lock"),
      JSON.stringify({
        schemaVersion: 1,
        pid: 999999,
        hostname: "stale-host",
        instanceId: "stale-1",
        startedAt: "2020-01-01T00:00:00.000Z",
        heartbeatAt: "2020-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    const results = await Promise.all([
      acquireProjectLock(projectRoot, {
        takeoverStaleLock: true,
        instanceId: "winner-a",
        isPidAlive: (pid) => pid === process.pid,
      }),
      acquireProjectLock(projectRoot, {
        takeoverStaleLock: true,
        instanceId: "winner-b",
        isPidAlive: (pid) => pid === process.pid,
      }),
    ]);
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    for (const w of winners) {
      if (w.ok) await w.handle.release();
    }
  });

  it("B3 ai-generation-gate mutex & TaskManager readonly guards", async () => {
    const projectRoot = await makeProject("avw-audit-gate-");
    let authCalls = 0;
    const tasks: Array<Record<string, unknown>> = [];
    const host: AiGateHost = {
      projectRoot,
      listTasks: () => tasks as never,
      getTask: () => null,
      cancelTask: async () => ({ ok: false, error: { code: "not-found", message: "missing" } }),
      prepareGenerationBatch: async (input) => ({
        ok: true,
        data: {
          id: `b-${authCalls + 1}`,
          createdAt: new Date().toISOString(),
          items: (input as { items: unknown[] }).items as never,
          totalCount: 1,
          estimatedAmount: 1,
          batchLimit: 50,
          concurrencyLimit: 1,
          costKind: "simulated",
          costDescription: "sim",
          fingerprint: `fp-${authCalls + 1}`,
        },
      }),
      authorizeGenerationBatch: async () => {
        authCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        const task = {
          id: `t-${authCalls}`,
          type: "generation",
          state: "queued",
          lifecycleState: "queued",
          generation: {
            item: {
              objectId: "镜头-001",
              category: "keyframe",
              purpose: "关键帧-01",
              model: "lib-image-2.6-s",
              prompt: "hello",
              references: [],
            },
          },
        };
        tasks.push(task);
        return {
          ok: true,
          data: { batchId: `b-${authCalls}`, authorizationId: `a-${authCalls}`, tasks: [task as never] },
        };
      },
      redownloadTask: async () => ({ ok: false, error: { code: "na", message: "na" } }),
      recheckRemoteTask: async () => ({ ok: false, error: { code: "na", message: "na" } }),
      retryFailedTask: async () => ({ ok: false, error: { code: "na", message: "na" } }),
      readWriteMode: () => "direct",
      readAiAutoGenerate: () => true,
      readAiAutoGenerateLimits: () => ({
        imageMaxItems: 1,
        imageMaxCredits: 100,
        videoMaxItems: 0,
        videoMaxCredits: 0,
        confirmVideoAlways: true,
      }),
      readGlobalConcurrency: () => 1,
    };
    const item = {
      objectId: "镜头-001",
      category: "keyframe",
      purpose: "关键帧-01",
      model: "lib-image-2.6-s",
      prompt: "hello",
      count: 1,
      references: [],
    };
    const [r1, r2] = await Promise.all([
      submitAiGenerationGate(host, { items: [item] }),
      submitAiGenerationGate(host, { items: [item] }),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(authCalls).toBe(1);

    const roManager = await createTaskManager({ projectRoot, readWriteMode: () => "readonly" });
    expect((await roManager.triggerExport({})).ok).toBe(false);
    expect((await roManager.triggerHealthCheck()).ok).toBe(false);
    expect((await roManager.clearTaskHistory(["x"])).ok).toBe(false);
    expect((await roManager.cancelTask("x")).ok).toBe(false);
    expect(await roManager.pauseStaleBatchTasks("test")).toBe(0);
    await roManager.close();
  });

  it("B3 secret redaction parity & B4 media-protocol / ndjson / scheduler / codecs / leak-scan / avw-paths / xml / otio / caches", async () => {
    const redactedQuery = redactSecrets(
      "https://example.com/a?x-access-key=AK1&x-secret-key=SK2&usertoken=UT3&client_secret=CS4&password=PW5&passwd=PW6&sig=SG7",
    );
    for (const secret of ["AK1", "SK2", "UT3", "CS4", "PW5", "PW6", "SG7"]) {
      expect(redactedQuery).not.toContain(secret);
    }

    const obj = redactValue({
      access_key: "secret-a",
      private_key: "secret-b",
      signing_key: "secret-c",
      useruuid: "secret-d",
      webid: "secret-e",
    }) as Record<string, string>;
    for (const val of Object.values(obj)) {
      expect(val).toBe("[REDACTED]");
    }

    const logDir = await makeTempDir("avw-audit-log-");
    const rlog = createRuntimeLog(logDir);
    rlog.write("info", "test", { useruuid: "u-secret", webid: "w-secret", signing_key: "s-secret" });
    await rlog.flush();
    const logContent = await readFile(path.join(logDir, "application.jsonl"), "utf8");
    expect(logContent).not.toContain("u-secret");
    expect(logContent).not.toContain("w-secret");
    expect(logContent).not.toContain("s-secret");

    // media-protocol .avif
    expect(ALLOWED_MEDIA_MIME_TYPES[".avif"]).toBe("image/avif");

    // ndjson-line-feed buffer bound
    const feed = createNdjsonLineFeed({ maxBufferChars: 16 });
    expect(() => feed.push("a".repeat(20))).toThrow();

    // scheduler invokes onDrop on requestCancel
    const scheduler = createTaskScheduler();
    let releaseFirst!: () => void;
    let dropped = false;
    scheduler.submit("first", "serial-local", () => new Promise<void>((r) => { releaseFirst = r; }));
    scheduler.submit("second", "serial-local", async () => undefined, { onDrop: () => { dropped = true; } });
    expect(scheduler.requestCancel("second")).toBe("queued");
    expect(dropped).toBe(true);
    releaseFirst();
    await scheduler.close();

    // image-codecs DRI/SOS bounds
    const badDri = Buffer.from([0xff, 0xd8, 0xff, 0xdd, 0x00, 0x02, 0xff, 0xd9]);
    expect(() => decodeJpegPixels(badDri)).toThrow();

    // leak-scan keeps Chinese punctuation and flags /tmp, /var, /root
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.enabled = true;
    bundle.platforms.douyin.body = "路径 /tmp/secret.png，还有 /var/log/a.txt。";
    const hits = scanPublishBundleLeaks(bundle);
    expect(hits.some((h) => h.token === "/tmp/secret.png")).toBe(true);
    expect(hits.some((h) => h.token === "/var/log/a.txt")).toBe(true);

    // avw-paths rejects colon & trailing dots/spaces
    expect(() => assertSafeAvwSegment("foo:bar")).toThrow();
    expect(() => assertSafeAvwSegment("foo.")).toThrow();
    expect(() => assertSafeAvwSegment("foo ")).toThrow();

    // fcp7xml NTSC + control-char stripping & otio finite safety
    const xml = renderFcp7Xml({
      name: "bad\u0000name",
      fps: 23.976,
      aspectRatio: "16:9",
      clips: [{
        order: 1,
        usageId: "u1",
        shotId: "s1",
        shotKey: "s1",
        storyboardNames: [],
        segmentDirName: "01_s1",
        timelineClipName: "c\u00011",
        sourceDurationSeconds: 1,
        trimStartSeconds: 0,
        trimEndSeconds: 1,
        effectiveSeconds: 1,
        startSeconds: 0,
        endSeconds: 1,
        stagedMediaAbsolutePath: null,
        fileName: "a.mp4",
        packageMediaRelativePath: "./a.mp4",
        clipType: "video",
        fitMode: "cover",
        audioEnabled: false,
        audioVolume: 0,
        missing: false,
      }],
    });
    expect(xml).toContain("<timebase>24</timebase><ntsc>TRUE</ntsc>");
    expect(xml).not.toContain("\u0000");
    expect(xml).not.toContain("\u0001");

    const otio = JSON.parse(renderOtioTimeline({
      name: "t",
      fps: Number.NaN,
      aspectRatio: "16:9",
      clips: [],
      subtitles: [],
    })) as { metadata: { avw_fps: number } };
    expect(otio.metadata.avw_fps).toBe(25);

    // asset-cache rejects arrays & backs up corrupt file; unbindDreaminaCanvas refuses corrupt file
    const projectRoot = await makeProject("avw-audit-corrupt-");
    await mkdir(path.dirname(libtvAssetCachePath(projectRoot)), { recursive: true });
    await writeFile(libtvAssetCachePath(projectRoot), "[]", "utf8");
    await expect(
      recordUploadedAssetCache(projectRoot, {
        localSha256: "a".repeat(64),
        platform: "libtv",
        remoteAssetId: "id1",
      }),
    ).rejects.toBeInstanceOf(CorruptAssetCacheError);

    await mkdir(path.dirname(dreaminaBindingsPath(projectRoot)), { recursive: true });
    await writeFile(dreaminaBindingsPath(projectRoot), "{bad json", "utf8");
    await expect(unbindDreaminaCanvas(projectRoot)).rejects.toBeInstanceOf(CorruptDreaminaBindingsError);

    // freeform-gen invalid duration
    const durRes = await previewFreeformOrder(projectRoot, {
      modality: "video",
      model: "star-video2.5",
      prompt: "test",
      duration: "-5",
      references: [],
    });
    expect(durRes.ok).toBe(false);
    if (!durRes.ok) expect(durRes.code).toBe("invalid-duration");

    // extension-registry LibTV registerQuote hashes disk file when ref.sha256 omitted
    const settingsDir = await makeTempDir("avw-audit-libtv-s-");
    const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
    await settings.save({ generationExtension: { enabled: true, provider: "libtv" } });
    const imgPath = path.join(projectRoot, "assets", "library", "references", "diskhash.png");
    await mkdir(path.dirname(imgPath), { recursive: true });
    const diskPng = buildValidMockPngBuffer(4, 4, [1, 2, 3, 255]);
    await writeFile(imgPath, diskPng);
    const reg = createGenerationExtensionRegistry({
      settings,
      getProjectContext: () => ({ projectRoot, tasks: null }),
    });
    const quoted = reg.registerQuote({
      providerId: "libtv",
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "test",
      references: [{ path: "assets/library/references/diskhash.png" }],
      estimatedCredits: 1,
      minimumCreditCeiling: 1,
      requiresConfirmation: true,
    });
    // Mutating file on disk invalidates dispatch even when sha256 omitted
    await writeFile(imgPath, buildValidMockPngBuffer(4, 4, [9, 8, 7, 255]));
    const consumed = reg.consumeQuoteForDispatch({
      quoteId: quoted.quoteId,
      providerId: "libtv",
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "test",
      references: [{ path: "assets/library/references/diskhash.png" }],
      approvedCreditCeiling: 1,
    });
    expect(consumed.ok).toBe(false);
    if (!consumed.ok) expect(consumed.code).toBe("dreamina-quote-invalid");
  });

  it("B2/B3 routes: order-preview and cover/generate reject unready LibTV instead of falling back to mock", async () => {
    const projectRoot = await makeProject("avw-audit-routes-");
    const svc = await startServiceFor(projectRoot, {
      generationExtension: { enabled: true, provider: "libtv" },
    });
    try {
      const orderRes = await fetch(`${svc.baseUrl}/api/project/references/order-preview`, {
        method: "POST",
        headers: svc.headers,
        body: JSON.stringify({
          modality: "image",
          model: "lib-image-2.6-s",
          prompt: "test",
          references: [],
        }),
      });
      const orderJson = (await orderRes.json()) as { ok: boolean; error?: { code: string } };
      expect(orderJson.ok).toBe(false);
      expect(orderJson.error?.code).toBe("generation-platform-not-ready");

      const coverRes = await fetch(`${svc.baseUrl}/api/publish/cover/generate`, {
        method: "POST",
        headers: svc.headers,
        body: JSON.stringify({ orientation: "16:9" }),
      });
      const coverJson = (await coverRes.json()) as { ok: boolean; error?: { code: string } };
      expect(coverJson.ok).toBe(false);
      expect(coverJson.error?.code).toBe("generation-platform-not-ready");
    } finally {
      await svc.session.close().catch(() => undefined);
    }
  });

  it("B3 export.ts: validateExportMediaFileName rejects traversal, separators, ADS, and trailing dot/space", () => {
    const segDir = path.join(tmpdir(), "avw-export-seg-check");
    for (const bad of ["", ".", "..", "../evil.mp4", "../../evil.mp4", "sub/clip.mp4", "sub\\clip.mp4", "C:clip.mp4", "clip.mp4:stream", "clip.mp4.", "clip.mp4 ", "clip\0.mp4"]) {
      const res = validateExportMediaFileName(bad, segDir, "素材文件名");
      expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
    }
    const ok = validateExportMediaFileName("shot-001_v001_c01.mp4", segDir, "素材文件名");
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.destPath).toBe(path.resolve(segDir, "shot-001_v001_c01.mp4"));
    }
    const okDoubleDot = validateExportMediaFileName("shot..01.mp4", segDir, "素材文件名");
    expect(okDoubleDot.ok).toBe(true);
  });
});
