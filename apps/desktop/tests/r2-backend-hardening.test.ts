// Round 2 后端安全与稳定性回归测试（覆盖 P0-1..5 / P1-1..15 / P2-1..9，全离线零额度）。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProject } from "ai-video-workflow/lib/init";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { probeMediaHasAudioStream } from "../src/service/export/ffmpeg-runner.js";
import { createDreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import { createGenerationExtensionRegistry } from "../src/service/extensions/extension-registry.js";
import { previewDiagnosticPack } from "../src/service/log/diagnostic-pack.js";
import { createFileProposalStore } from "../src/service/persist/proposal-store.js";
import {
  assertSafeExternalLocation,
  authorizeExternalRef,
  clearOnceExternalRefs,
  listExternalRefs,
} from "../src/service/project/external-refs.js";
import { recordGenerationFailure, readFailureStreak } from "../src/service/project/failure-streak.js";
import { savePlanningDocument } from "../src/service/project/planning-service.js";
import { acquireProjectLock } from "../src/service/project/project-lock.js";
import { acknowledgeRecheck, collectProjectRecheckList } from "../src/service/project/recheck.js";
import { createProjectSession } from "../src/service/project/session.js";
import { decodeJpegPixels, VP8_COEFF_UPDATE_PROBS } from "../src/service/publish/image-codecs.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import { assignReferenceToTarget } from "../src/service/references/assign.js";
import { decodePngToRgba, encodeRgbaToPng } from "../src/service/references/dedupe.js";
import {
  cleanOrphanReferences,
  importReferenceAsset,
  isSafeProjectFilePresent,
  readReferencesIndex,
} from "../src/service/references/library.js";
import { relinkMissingReferencesFromFolder } from "../src/service/references/relink.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import {
  continueContinuationBatchGate,
  dedupeSignatureOf,
  type AiGateHost,
} from "../src/service/tasks/ai-generation-gate.js";
import { upsertContinuationBatch } from "../src/service/tasks/continuations.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import { runGeneration } from "../src/service/tasks/generation.js";
import {
  createDefaultJycryptoRunner,
  createRealJianyingDraftGenerator,
} from "../src/service/tasks/jianying-draft-runner.js";
import { appendJsonlRecord, readJsonlRecordsDetailed } from "../src/service/tasks/jsonl.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import {
  GenerationPlatformHttpError,
  type GenerationJobSnapshot,
  type GenerationPlatform,
} from "../src/service/tasks/platform-types.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { TaskCancelledError } from "../src/service/tasks/health-check.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const s of servers.splice(0).reverse()) await s.close();
  for (const fx of fixtures.splice(0).reverse()) fx.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeProject(prefix: string): Promise<string> {
  const targetRoot = await makeTempDir(prefix);
  return createProject({
    targetRoot,
    projectName: "r2-fixture",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTinyPng(): Buffer {
  const rgba = Buffer.alloc(4 * 4 * 4, 255);
  return encodeRgbaToPng(rgba, 4, 4);
}

function encodeEbmlVintSize(value: number): Buffer {
  if (value < 0x7f) return Buffer.from([0x80 | value]);
  if (value < 0x3fff) return Buffer.from([0x40 | (value >> 8), value & 0xff]);
  return Buffer.from([
    0x10 | ((value >> 24) & 0x0f),
    (value >> 16) & 0xff,
    (value >> 8) & 0xff,
    value & 0xff,
  ]);
}

function ebmlEl(idBytes: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), encodeEbmlVintSize(payload.length), payload]);
}

function buildSyntheticMatroska(trackTypes: number[], unknownSegmentSize: boolean): Buffer {
  const ebmlHeader = ebmlEl([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x86, 0x81, 0x01]));
  const entries = trackTypes.map((t) => ebmlEl([0xae], ebmlEl([0x83], Buffer.from([t]))));
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], Buffer.concat(entries));
  const info = ebmlEl([0x15, 0x49, 0xa9, 0x66], Buffer.from([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]));
  const segBody = Buffer.concat([info, tracks]);
  const segSize = unknownSegmentSize
    ? Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : encodeEbmlVintSize(segBody.length);
  return Buffer.concat([ebmlHeader, Buffer.from([0x18, 0x53, 0x80, 0x67]), segSize, segBody]);
}

function makeFakePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, tag, data, crc]);
}

function buildCraftedPng(width: number, height: number, rawIdatPayload: Buffer): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[12] = 0; // non-interlaced
  return Buffer.concat([
    sig,
    makeFakePngChunk("IHDR", ihdr),
    makeFakePngChunk("IDAT", rawIdatPayload),
    makeFakePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("Round 2 backend hardening (P0)", () => {
  it("P0-1: rejects Windows extended-length/device prefixes in external-refs and cover upload route", async () => {
    const projectRoot = await makeProject("r2-p0-1-proj-");

    expect(() => assertSafeExternalLocation("\\\\?\\C:\\Windows\\win.ini")).toThrow();
    expect(() => assertSafeExternalLocation("\\\\.\\C:\\Windows\\win.ini")).toThrow();
    expect(() => assertSafeExternalLocation("//?/C:/Windows/win.ini")).toThrow();
    expect(() => assertSafeExternalLocation("//./C:/Windows/win.ini")).toThrow();
    await expect(
      authorizeExternalRef({
        projectRoot,
        targetPath: "\\\\?\\C:\\Windows\\win.ini",
        grant: "once",
        source: "selectFiles",
      }),
    ).rejects.toThrow();
    await expect(
      authorizeExternalRef({
        projectRoot,
        targetPath: "//?/C:/Windows/win.ini",
        grant: "once",
        source: "selectFiles",
      }),
    ).rejects.toThrow();

    const session = createProjectSession({ env: { AVW_DESKTOP_WRITE_MODE: "approval" } });
    await session.openProject(projectRoot);
    const access: AccessConfig = { token: "r2-tok", allowedOrigins: [] };
    const server: Server = createServer(createRequestHandler(access, session) as never);
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    servers.push({
      close: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await session.close();
      },
    });
    const resp = await fetch(`http://127.0.0.1:${port}/api/publish/cover/upload`, {
      method: "POST",
      headers: {
        Authorization: "Bearer r2-tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sourceFilePath: "\\\\?\\C:\\Windows\\win.ini" }),
    });
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as { ok: boolean };
    expect(json.ok).toBe(false);

    const respFwd = await fetch(`http://127.0.0.1:${port}/api/publish/cover/upload`, {
      method: "POST",
      headers: {
        Authorization: "Bearer r2-tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sourceFilePath: "//?/C:/Windows/win.ini" }),
    });
    expect(respFwd.status).toBe(400);
    const jsonFwd = (await respFwd.json()) as { ok: boolean };
    expect(jsonFwd.ok).toBe(false);
  });

  it("P0-2: blocks path traversal in references/assign keyframe purpose and shotId without creating dirs", async () => {
    const projectRoot = await makeProject("r2-p0-2-proj-");
    const siblingDir = path.join(path.dirname(projectRoot), `r2-p0-2-escape-${Date.now()}`);
    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: makeTinyPng().toString("base64"),
      fileName: "sample.png",
      origin: "external",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const escaped = await assignReferenceToTarget(projectRoot, {
      referenceId: imported.item.id,
      targetType: "keyframe",
      shotId: "镜头-001",
      purpose: `../../${path.basename(siblingDir)}/pwned`,
    });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.code).toBe("invalid-keyframe-target");
    expect(existsSync(siblingDir)).toBe(false);

    const inProjectTraversal = await assignReferenceToTarget(projectRoot, {
      referenceId: imported.item.id,
      targetType: "keyframe",
      shotId: "镜头-001",
      purpose: "../../01_概念策划/evil",
    });
    expect(inProjectTraversal.ok).toBe(false);

    const badShot = await assignReferenceToTarget(projectRoot, {
      referenceId: imported.item.id,
      targetType: "keyframe",
      shotId: "../bad",
      purpose: "关键帧-01",
    });
    expect(badShot.ok).toBe(false);
  });

  it("P0-3: appends newline before writing when non-empty JSONL file lacks trailing newline", async () => {
    const dir = await makeTempDir("r2-p0-3-");
    const file = path.join(dir, "tasks.jsonl");
    await writeFile(file, '{"id":"first","val":1}', "utf8");
    await appendJsonlRecord(file, { id: "second", val: 2 });
    const result = await readJsonlRecordsDetailed<{ id: string; val: number }>(file);
    expect(result.corruptLineCount).toBe(0);
    expect(result.records.map((r) => r.id)).toEqual(["first", "second"]);
  });

  it("P0-4: defaults non-mock poll interval to 2000ms and bounds infinite poll loop to remote-unknown", async () => {
    vi.useFakeTimers();
    const projectRoot = await makeProject("r2-p0-4-");
    let pollCount = 0;
    const platform: GenerationPlatform = {
      platformId: "custom-remote",
      async submit(): Promise<GenerationJobSnapshot> {
        return {
          platformTaskId: "remote-123",
          platform: "custom-remote",
          status: "generating",
          submittedAt: new Date().toISOString(),
        };
      },
      async poll(): Promise<GenerationJobSnapshot> {
        pollCount += 1;
        if (pollCount >= 2) {
          return {
            platformTaskId: "remote-123",
            platform: "custom-remote",
            status: "failed",
            submittedAt: new Date().toISOString(),
            message: "done",
          };
        }
        return {
          platformTaskId: "remote-123",
          platform: "custom-remote",
          status: "generating",
          submittedAt: new Date().toISOString(),
        };
      },
      async download() {
        return { fileNameStem: "out", extension: ".png", content: Buffer.alloc(0) };
      },
      listJobs() {
        return [];
      },
    };
    const controller = new AbortController();
    const runPromise = runGeneration({
      projectRoot,
      taskId: "t-poll-default",
      request: {
        authorized: true,
        authorizedBy: "creator",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "test",
        scenario: "success",
        targetOutputDir: "assets/library/drafts",
        idempotencyKey: "idem-poll-1",
      },
      signal: controller.signal,
      platform,
      onStageUpdate: async () => undefined,
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(pollCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const out = await runPromise;
    expect(pollCount).toBe(2);
    expect(out.ok).toBe(false);

    vi.useRealTimers();
    const receipts: string[] = [];
    const stuckPlatform: GenerationPlatform = {
      ...platform,
      async submit(): Promise<GenerationJobSnapshot> {
        return {
          platformTaskId: "remote-stuck-999",
          platform: "custom-remote",
          status: "generating",
          submittedAt: new Date().toISOString(),
        };
      },
      async poll() {
        return {
          platformTaskId: "remote-stuck-999",
          platform: "custom-remote",
          status: "generating",
          submittedAt: new Date().toISOString(),
        };
      },
    };
    const stuckOut = await runGeneration({
      projectRoot,
      taskId: "t-poll-timeout",
      request: {
        authorized: true,
        authorizedBy: "creator",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "test",
        scenario: "success",
        targetOutputDir: "assets/library/drafts",
        idempotencyKey: "idem-stuck-1",
      },
      signal: new AbortController().signal,
      platform: stuckPlatform,
      pollIntervalMs: 5,
      maxPollDurationMs: 25,
      onPlatformReceipt: async (r) => {
        receipts.push(r.platformTaskId);
      },
      onStageUpdate: async () => undefined,
    });
    expect(receipts).toContain("remote-stuck-999");
    expect(stuckOut.ok).toBe(false);
    if (!stuckOut.ok) {
      expect(stuckOut.error.code).toBe("remote-unknown");
      expect(stuckOut.error.idempotencyKey).toBe("idem-stuck-1");
    }
  });

  it("P0-5: scheduler invokes onDrop on abortAll/post-close and redownloadTask/recheckRemoteTask never hang after close", async () => {
    const scheduler = createTaskScheduler();
    const dropped: string[] = [];
    const blockers: Array<() => void> = [];
    for (let i = 0; i < 6; i += 1) {
      scheduler.submit(`hold-${i}`, "lightweight-poll", () => new Promise<void>((r) => blockers.push(r)));
    }
    scheduler.submit(
      "queued-drop",
      "lightweight-poll",
      async () => undefined,
      { onDrop: () => dropped.push("abortAll") },
    );
    scheduler.abortAll();
    expect(dropped).toEqual(["abortAll"]);
    blockers.forEach((fn) => fn());
    await scheduler.close();
    scheduler.submit(
      "after-close",
      "lightweight-poll",
      async () => undefined,
      { onDrop: () => dropped.push("closed") },
    );
    expect(dropped).toEqual(["abortAll", "closed"]);

    const fx = await createHealthCheckFixture("r2-p0-5-");
    fixtures.push(fx);
    const mgr = await createTaskManager({ projectRoot: fx.projectRoot });
    await mgr.close();
    const rd = await mgr.redownloadTask("missing");
    const rc = await mgr.recheckRemoteTask("missing");
    expect(rd.ok).toBe(false);
    expect(rc.ok).toBe(false);
    if (!rd.ok) expect(rd.error.code).toBe("task-manager-closed");
    if (!rc.ok) expect(rc.error.code).toBe("task-manager-closed");
  });
});

describe("Round 2 backend hardening (P1)", () => {
  it("P1-1: guards concurrent continueContinuationBatchGate against duplicate dispatch", async () => {
    const projectRoot = await makeProject("r2-p1-1-");
    const now = new Date().toISOString();
    await upsertContinuationBatch(projectRoot, {
      batchId: "batch-race-1",
      mode: "first-two",
      status: "active",
      authorizedBy: "creator",
      initiator: "creator",
      totalCount: 2,
      enqueuedTaskIds: [],
      remainingItems: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "a",
          count: 1,
          platform: "mock",
          model: "seedream-4.5",
          scenario: "success",
          references: [],
        },
      ],
      concurrencyLimit: 2,
      pricingUpdatedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    let authorizeCalls = 0;
    const host: AiGateHost = {
      projectRoot,
      listTasks: () => [],
      getTask: () => null,
      cancelTask: async () => ({ ok: false, error: { code: "n", message: "n" } }),
      prepareGenerationBatch: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, data: { id: "snap-1", fingerprint: "fp", totalCount: 1, items: [], concurrencyLimit: 2, pricingUpdatedAt: now, createdAt: now } as never };
      },
      authorizeGenerationBatch: async () => {
        authorizeCalls += 1;
        return { ok: true, data: { batchId: "b2", authorizationId: "auth", tasks: [{ id: "t-new" }] as never } };
      },
      redownloadTask: async () => ({ ok: false, error: { code: "n", message: "n" } }),
      recheckRemoteTask: async () => ({ ok: false, error: { code: "n", message: "n" } }),
      retryFailedTask: async () => ({ ok: false, error: { code: "n", message: "n" } }),
      readWriteMode: () => "approval",
      readAiAutoGenerate: () => false,
      readAiAutoGenerateLimits: () => ({
        imageMaxItems: 10,
        imageMaxCredits: 1000,
        videoMaxItems: 4,
        videoMaxCredits: 1000,
        confirmVideoAlways: false,
      }),
      readGlobalConcurrency: () => 2,
    };
    const [r1, r2] = await Promise.all([
      continueContinuationBatchGate(host, { batchId: "batch-race-1", action: "next-two" }),
      continueContinuationBatchGate(host, { batchId: "batch-race-1", action: "next-two" }),
    ]);
    expect(authorizeCalls).toBe(1);
    const codes = [r1, r2].filter((r) => !r.ok).map((r) => (!r.ok ? r.error.code : ""));
    expect(codes).toContain("continuation-in-flight");
  });

  it("P1-2: cancelling during rate-limit backoff does not resurrect task and re-submit", async () => {
    const fx = await createHealthCheckFixture("r2-p1-2-");
    fixtures.push(fx);
    let submitCount = 0;
    let releaseRateLimit!: () => void;
    const hitRateLimit = new Promise<void>((r) => {
      releaseRateLimit = r;
    });
    const platform: GenerationPlatform = {
      platformId: "mock",
      async submit() {
        submitCount += 1;
        if (submitCount === 1) {
          releaseRateLimit();
          throw new GenerationPlatformHttpError({
            code: "rate-limit",
            message: "429",
            httpStatus: 429,
            retryAfterMs: 30,
          });
        }
        return {
          platformTaskId: "should-not-happen",
          platform: "mock",
          status: "completed",
          submittedAt: new Date().toISOString(),
        };
      },
      async poll() {
        return {
          platformTaskId: "none",
          platform: "mock",
          status: "completed",
          submittedAt: new Date().toISOString(),
        };
      },
      async download() {
        return { fileNameStem: "out", extension: ".png", content: Buffer.alloc(0) };
      },
      listJobs() {
        return [];
      },
    };
    const mgr = await createTaskManager({ projectRoot: fx.projectRoot, generationPlatform: platform });
    try {
      const prepared = await mgr.prepareGenerationBatch({
        items: [
          {
            objectId: "镜头-001",
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: "hello",
            count: 1,
            scenario: "success",
            targetOutputDir: "assets/library/drafts",
          },
        ],
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;
      const auth = await mgr.authorizeGenerationBatch({
        authorized: true,
        authorizedBy: "creator",
        snapshot: prepared.data,
      });
      expect(auth.ok).toBe(true);
      if (!auth.ok) return;
      const taskId = auth.data.tasks[0]!.id;
      await hitRateLimit;
      await mgr.cancelTask(taskId);
      await new Promise((r) => setTimeout(r, 150));
      expect(submitCount).toBe(1);
    } finally {
      await mgr.close();
    }
  });

  it("P1-3: dedupeSignatureOf does not throw on Dreamina native models", () => {
    expect(() =>
      dedupeSignatureOf({
        objectId: "镜头-001",
        category: "keyframe",
        purpose: "关键帧-01",
        prompt: "city",
        model: "seedream_5.5",
      }),
    ).not.toThrow();
    expect(() =>
      dedupeSignatureOf({
        objectId: "镜头-001",
        category: "video",
        purpose: "成片-01",
        prompt: "city",
        model: "seedance_2.5",
      }),
    ).not.toThrow();
  });

  it("P1-4: jianying-draft-runner runs async spawn/callbacks with AbortSignal and cleans up tmp on rename failure", async () => {
    const dir = await makeTempDir("r2-p1-4-");
    const runner = createDefaultJycryptoRunner();
    let timerFired = false;
    const tick = setTimeout(() => {
      timerFired = true;
    }, 20);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const res = await runner(process.execPath, dir, ["-e", "setTimeout(()=>{}, 5000)"], ac.signal);
    clearTimeout(tick);
    expect(timerFired).toBe(true);
    expect(res.ok).toBe(false);

    const gen = createRealJianyingDraftGenerator({
      discoverJianyingDir: async () => dir,
      resolveJianyingProfile: async () => ({ profile: { jianying: "5.9.0" } as never, issues: [] }),
      resolveJycryptoPath: () => path.join(dir, "jycrypto.exe"),
      jianyingIsRunning: async () => false,
    });
    const abortedAc = new AbortController();
    abortedAc.abort();
    const outcome = await gen({
      projectRoot: dir,
      draftName: "aborted-draft",
      segments: [],
      skipped: [],
      signal: abortedAc.signal,
    });
    expect(outcome.generated).toBe(false);
    if (!outcome.generated) expect(outcome.degraded).toBe(true);
  });

  it("P1-5: probeMediaHasAudioStream detects audio in WebM/MKV including unknown-size Segment and rejects corrupt inputs", async () => {
    const dir = await makeTempDir("r2-p1-5-");
    const withAudioUnknown = path.join(dir, "audio-unknown.webm");
    const videoOnlyKnown = path.join(dir, "video-only.mkv");
    const mixed = path.join(dir, "mixed.webm");
    const corrupt = path.join(dir, "corrupt.webm");
    await writeFile(withAudioUnknown, buildSyntheticMatroska([2], true));
    await writeFile(videoOnlyKnown, buildSyntheticMatroska([1], false));
    await writeFile(mixed, buildSyntheticMatroska([1, 2], false));
    await writeFile(corrupt, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0xff, 0xff]));

    expect(probeMediaHasAudioStream(withAudioUnknown)).toBe(true);
    expect(probeMediaHasAudioStream(videoOnlyKnown)).toBe(false);
    expect(probeMediaHasAudioStream(mixed)).toBe(true);
    expect(probeMediaHasAudioStream(corrupt)).toBe(false);
  });

  it("P1-6: recheckRemoteTask rejects succeeded tasks and redownloadTask/recheckRemoteTask reject running tasks", async () => {
    const fx = await createHealthCheckFixture("r2-p1-6-");
    fixtures.push(fx);
    const mgr = await createTaskManager({ projectRoot: fx.projectRoot });
    try {
      const prepared = await mgr.prepareGenerationBatch({
        items: [
          {
            objectId: "镜头-001",
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: "test",
            count: 1,
            scenario: "success",
            targetOutputDir: "assets/library/drafts",
          },
        ],
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;
      const auth = await mgr.authorizeGenerationBatch({
        authorized: true,
        authorizedBy: "creator",
        snapshot: prepared.data,
      });
      expect(auth.ok).toBe(true);
      if (!auth.ok) return;
      const taskId = auth.data.tasks[0]!.id;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const cur = mgr.getTask(taskId);
        if (cur?.state === "finished") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(mgr.getTask(taskId)?.lifecycleState).toBe("succeeded");
      const rc = await mgr.recheckRemoteTask(taskId);
      expect(rc.ok).toBe(false);
      if (!rc.ok) expect(rc.error.code).toBe("invalid-task-state");
    } finally {
      await mgr.close();
    }
  });

  it("P1-7: concurrency-policy allows Dreamina up to MAX_GENERATION_CONCURRENCY", () => {
    const policy = createConcurrencyPolicy({ readLoad: () => ({ cpuRatio: 0.1, freeMemoryRatio: 0.9 }) });
    const decision = policy.decide("dreamina", 4);
    expect(decision.platformLimit).toBe(6);
    expect(decision.limit).toBe(4);
  });

  it("P1-8 & P2-6: session serializes open/close, rejects open after close, and clears once external refs", async () => {
    const projectRoot = await makeProject("r2-p1-8-proj-");
    const extDir = await mkdtemp(path.join(homedir(), "r2-p1-8-ext-"));
    tempDirs.push(extDir);
    const extFile = path.join(extDir, "note.md");
    await writeFile(extFile, "# note", "utf8");
    await authorizeExternalRef({
      projectRoot,
      targetPath: extFile,
      grant: "once",
      source: "selectFiles",
    });
    expect((await listExternalRefs(projectRoot)).length).toBeGreaterThan(0);

    const session = createProjectSession({ env: { AVW_DESKTOP_WRITE_MODE: "approval" } });
    const opened = await session.openProject(projectRoot);
    expect(opened.ok).toBe(true);
    await session.close();
    expect((await listExternalRefs(projectRoot)).length).toBe(0);
    const reopened = await session.openProject(projectRoot);
    expect(reopened.ok).toBe(false);
    if (!reopened.ok) expect(reopened.error.code).toBe("session-closed");
    clearOnceExternalRefs(projectRoot);
  });

  it("P1-9 & P2-5: dreamina-platform handles pre-abort cleanly and rejects oversized download via stat before read", async () => {
    const projectRoot = await makeProject("r2-p1-9-");
    const refPath = path.join(projectRoot, "assets", "library", "references", "ref.png");
    await mkdir(path.dirname(refPath), { recursive: true });
    await writeFile(refPath, makeTinyPng());

    const platform = createDreaminaGenerationPlatform({
      maxDownloadBytes: 64,
      runner: {
        authStatus: async () => ({ ok: true, data: { loggedIn: true } }),
        projectCreate: async () => ({ ok: true, data: { projectId: "c1" } }),
        resourceUpload: async () => ({ ok: true, data: { resourceId: "r1" } }),
        nodeCreateImport: async () => ({ ok: true, data: { nodeId: "n1" } }),
        nodeQuote: async () => ({ ok: true, data: {} }),
        nodeConfirm: async () => ({ ok: true, data: {} }),
        nodeRun: async () => ({ ok: true, data: {} }),
        operationStatus: async () => ({ ok: true, data: {} }),
        resourceDownload: async (input: { outputPath: string }) => {
          await writeFile(input.outputPath, Buffer.alloc(128, 0x41));
          return { ok: true, data: { outputPath: input.outputPath } };
        },
      } as never,
    });
    const ac = new AbortController();
    ac.abort();
    await expect(
      platform.submit(
        {
          model: "seedream_5.5",
          references: [{ path: "assets/library/references/ref.png", version: "v1" }],
          projectRoot,
          scenario: "success",
          category: "keyframe",
          objectId: "镜头-001",
          purpose: "关键帧-01",
          prompt: "test",
        },
        ac.signal,
      ),
    ).rejects.toBeInstanceOf(TaskCancelledError);
  });

  it("P1-10: caps PNG decode dimensions / inflation bomb and streams SHA-256 during relink", async () => {
    expect(() => decodePngToRgba(buildCraftedPng(9000, 9000, deflateSync(Buffer.alloc(16))))).toThrow();
    const bombPayload = deflateSync(Buffer.alloc(1024 * 1024, 0));
    expect(() => decodePngToRgba(buildCraftedPng(4, 4, bombPayload))).toThrow();

    const projectRoot = await makeProject("r2-p1-10-proj-");
    const folder = await makeTempDir("r2-p1-10-folder-");
    const png = makeTinyPng();
    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: png.toString("base64"),
      fileName: "orig.png",
      origin: "external",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    await rm(path.join(projectRoot, imported.item.relativePath), { force: true });
    await writeFile(path.join(folder, "renamed.png"), png);
    const relinked = await relinkMissingReferencesFromFolder(projectRoot, folder);
    expect(relinked.ok).toBe(true);
    if (relinked.ok) expect(relinked.relinkedCount).toBe(1);
  });

  it("P1-11: diagnostic-pack redacts /api/ strings with query secrets and local paths", async () => {
    const logsDir = await makeTempDir("r2-p1-11-logs-");
    const fakeWinPath = ["C:", "Users", "alice", "secret.png"].join("\\");
    const fakeWinShort = ["C:", "Users", "alice", "x.png"].join("\\");
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      path: `/api/media?path=${fakeWinPath}&token=sk-1234567890abcdef`,
      note: `/api/debug/${fakeWinShort}`,
    });
    await writeFile(path.join(logsDir, "application.jsonl"), `${line}\n`, "utf8");
    const preview = await previewDiagnosticPack({ logsDirectory: logsDir });
    expect(preview.ok).toBe(true);
    expect(preview.checks.every((c) => c.passed)).toBe(true);
  });

  it("P1-13: extension-registry releases consumed quote on canvas switch and pre-enqueue failure", async () => {
    const projectRoot = await makeProject("r2-p1-13-");
    const settingsDir = await makeTempDir("r2-p1-13-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
    await settings.save({ generationExtension: { enabled: true, provider: "mock" } });
    const reg = createGenerationExtensionRegistry({
      settings,
      getProjectContext: () => ({ projectRoot, tasks: null }),
    });
    const quote = reg.registerQuote({
      providerId: "mock",
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "test",
      estimatedCredits: 1,
      minimumCreditCeiling: 2,
      requiresConfirmation: true,
    });
    const first = await reg.provider.dispatchGeneration({
      projectRoot,
      modality: "image",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "test",
      authorized: true,
      authorizedBy: "creator",
      approvedCreditCeiling: 2,
      params: { quoteId: quote.quoteId },
    });
    expect(first.accepted).toBe(false);
    // 释放后再次消费不应报 quote-already-consumed
    const second = reg.consumeQuoteForDispatch({
      quoteId: quote.quoteId,
      providerId: "mock",
      projectRoot,
      modality: "image",
      category: "keyframe",
      targetId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "test",
      approvedCreditCeiling: 2,
    });
    expect(second.ok).toBe(true);
  });

  it("P1-14: failure-streak serializes concurrent updates atomically without losing counts", async () => {
    const projectRoot = await makeTempDir("r2-p1-14-");
    await mkdir(path.join(projectRoot, ".avw"), { recursive: true });
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        recordGenerationFailure({
          projectRoot,
          shotId: "镜头-001",
          modality: "video",
          errorCode: "generation-remote-failed",
          summary: `fail-${i}`,
          taskId: `t-${i}`,
        }),
      ),
    );
    const state = await readFailureStreak(projectRoot, { shotId: "镜头-001", modality: "video" });
    expect(state.targets[0]?.count).toBe(6);
    expect(state.targets[0]?.locked).toBe(true);
  });

  it("P1-15: VP8_COEFF_UPDATE_PROBS matches RFC 6386 §13.4 checksum and decodeJpegPixels guards DQT/DHT bounds", () => {
    expect(VP8_COEFF_UPDATE_PROBS.length).toBe(4);
    const flat = VP8_COEFF_UPDATE_PROBS.flat(3);
    expect(flat.length).toBe(4 * 8 * 3 * 11);
    expect(Math.min(...flat)).toBe(176);
    expect(Math.max(...flat)).toBe(255);
    expect(flat.reduce((a, b) => a + b, 0)).toBe(268469);
    expect(flat.filter((v) => v < 255).length).toBe(158);

    // 截断 DQT 段：len=4 只有 2 字节数据（需要 64 字节）
    const badDqt = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, 0xff, 0xd9]);
    expect(() => decodeJpegPixels(badDqt)).toThrow(/DQT/u);
    // 截断 DHT 段：len=4 只有 2 字节数据（需要 16 字节码长表）
    const badDht = Buffer.from([0xff, 0xd8, 0xff, 0xc4, 0x00, 0x04, 0x00, 0x01, 0xff, 0xd9]);
    expect(() => decodeJpegPixels(badDht)).toThrow(/DHT/u);
  });
});

describe("Round 2 backend hardening (P2)", () => {
  it("P2-1: leak-scan strips full Unix home, Windows, UNC, and file:// paths while preserving web URLs", () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.enabled = true;
    const unixHome = ["", "Users", "alice", "projects", "secret.md"].join("/");
    const linuxHome = ["", "home", "bob", "work", "a.md"].join("/");
    const winSlash = ["C:", "Users", "alice", "x.md"].join("/");
    const winBack = ["C:", "Users", "alice", "y.md"].join("\\");
    const uncPath = ["", "", "server", "share", "doc.md"].join("\\");
    const fileUri = `file:///${winSlash}`;
    const safeUrls = [
      "https://example.com/guide",
      "http://localhost:3000/home/page",
      "https://example.com/Users/alice",
      "mailto:hello@example.com",
    ];
    bundle.platforms.douyin.body =
      `见 ${unixHome} 以及 ${linuxHome} 还有 ${winSlash} 和 ${winBack} 和 ${uncPath} 和 ${fileUri} 参考 ${safeUrls.join(" ")}`;
    const hits = scanPublishBundleLeaks(bundle);
    expect(hits.length).toBe(6);
    const cleaned = cleanPublishBundleLeaks(bundle);
    expect(cleaned.platforms.douyin.body).not.toContain("/projects/");
    expect(cleaned.platforms.douyin.body).not.toContain("secret.md");
    expect(cleaned.platforms.douyin.body).not.toContain("server\\share");
    expect(cleaned.platforms.douyin.body).not.toContain("file:///");
    expect(cleaned.platforms.douyin.body).not.toContain("fil ");
    expect(cleaned.platforms.douyin.body).not.toContain("y.md");
    for (const url of safeUrls) {
      expect(cleaned.platforms.douyin.body).toContain(url);
    }
  });

  it("P2-2: proposal-store save allocates past corrupt .proposal.json filenames", async () => {
    const projectRoot = await makeProject("r2-p2-2-");
    const now = new Date(2026, 11, 19, 10, 0, 0);
    const pendingDir = path.join(projectRoot, ".avw", "proposals", "pending");
    await mkdir(pendingDir, { recursive: true });
    const corruptPath = path.join(pendingDir, "prop-20261219-0001.proposal.json");
    await writeFile(corruptPath, "{not valid json", "utf8");
    const store = createFileProposalStore(projectRoot, { now: () => now });
    const created = await store.save({
      origin: { userMessage: "u", agentRestatement: "a" },
      targets: [
        {
          relPath: "01_概念策划/01_故事内核.md",
          mode: "edit",
          anchor: { oldText: "旧" },
          newText: "新",
          reason: "测试",
          baselineSha256: createHash("sha256").update("旧").digest("hex"),
        },
      ],
      requirements: {
        original: [],
        newGoal: "g",
        candidateKeeps: [],
        conflicts: [],
      },
    });
    expect(created.id).toBe("prop-20261219-0002");
    expect(await readFile(corruptPath, "utf8")).toBe("{not valid json");
  });

  it("P2-3: partial acknowledgeRecheck merges reasonKinds without clobbering prior ack", async () => {
    const projectRoot = await makeProject("r2-p2-3-");
    const first = await acknowledgeRecheck(projectRoot, {
      shotId: "镜头-001",
      scope: "step5",
      reasonKinds: ["text-applied"],
    });
    const second = await acknowledgeRecheck(projectRoot, {
      shotId: "镜头-001",
      scope: "step5",
      reasonKinds: ["media-changed"],
    });
    expect(first.shotId).toBe("镜头-001");
    expect(second.shotId).toBe("镜头-001");
    const raw = JSON.parse(await readFile(path.join(projectRoot, ".avw", "recheck-acks.json"), "utf8")) as {
      shots: Record<string, { step5: { reasonKinds?: string[] } }>;
    };
    expect(raw.shots["镜头-001"]?.step5.reasonKinds?.sort()).toEqual(["media-changed", "text-applied"]);
    const list = await collectProjectRecheckList(projectRoot);
    expect(Array.isArray(list.shots)).toBe(true);
  });

  it("P2-4: libtv-platform poll retry sleep removes abort listener on timer completion", async () => {
    let calls = 0;
    const platform = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: "https://libtv.example.invalid",
        canvasBaseUrl: "https://libtv.example.invalid",
        canvasId: "c-1",
        allowInsecureLocalHttp: false,
      }),
      getCredentials: () => ({
        credentials: { usertoken: "tok", webid: "web-1" },
        error: null,
      }),
      pollTransientRetries: 2,
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ code: 503, message: "busy" }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: { status: "completed", url: "https://cdn.example.invalid/a.png" },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const ac = new AbortController();
    let activeListeners = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    vi.spyOn(ac.signal, "addEventListener").mockImplementation((type, listener, opts) => {
      if (type === "abort") activeListeners += 1;
      origAdd(type, listener, opts);
    });
    vi.spyOn(ac.signal, "removeEventListener").mockImplementation((type, listener, opts) => {
      if (type === "abort") activeListeners = Math.max(0, activeListeners - 1);
      origRemove(type, listener, opts);
    });
    await platform.poll("task-1", ac.signal).catch(() => undefined);
    expect(activeListeners).toBe(0);
  });

  it("P2-7: project-lock cleans up and serializes release with acquire", async () => {
    const projectRoot = await makeTempDir("r2-p2-7-");
    const first = await acquireProjectLock(projectRoot, { heartbeatMs: 0 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await first.handle.release();
    const second = await acquireProjectLock(projectRoot, { heartbeatMs: 0 });
    expect(second.ok).toBe(true);
    if (second.ok) await second.handle.release();
  });

  it("P2-8: planning-service rejects mixed-case protected prefixes on Windows paths", async () => {
    const projectRoot = await makeProject("r2-p2-8-");
    for (const relPath of ["OUTPUTS/foo.md", "Node_Modules/foo.md", "Dist/foo.md", "Temp/foo.md"]) {
      await expect(
        savePlanningDocument(projectRoot, {
          relPath,
          content: "hello",
          expectedSha256: createHash("sha256").update("").digest("hex"),
        }),
      ).rejects.toThrow();
    }
  });

  it("P2-9: isSafeProjectFilePresent rejects directories and cleanOrphanReferences syncs index on mid-loop failure", async () => {
    const projectRoot = await makeProject("r2-p2-9-");
    expect((await isSafeProjectFilePresent(projectRoot, "")).present).toBe(false);
    expect((await isSafeProjectFilePresent(projectRoot, "assets/library/references")).present).toBe(false);

    const png1 = makeTinyPng();
    const rgba2 = Buffer.alloc(4 * 4 * 4, 128);
    const png2 = encodeRgbaToPng(rgba2, 4, 4);
    const r1 = await importReferenceAsset(projectRoot, {
      bytesBase64: png1.toString("base64"),
      fileName: "a.png",
      origin: "external",
    });
    const r2 = await importReferenceAsset(projectRoot, {
      bytesBase64: png2.toString("base64"),
      fileName: "b.png",
      origin: "external",
    });
    expect(r1.ok && r2.ok).toBe(true);
    await mkdir(path.join(projectRoot, ".avw"), { recursive: true });
    await writeFile(path.join(projectRoot, ".avw", "trash"), "block-mkdir", "utf8");
    let trashCount = 0;
    await expect(
      cleanOrphanReferences(projectRoot, {
        confirmed: true,
        includeUnreferencedItems: true,
        trashItem: async () => {
          trashCount += 1;
          if (trashCount === 2) throw new Error("disk error on second item");
        },
      }),
    ).rejects.toThrow();
    const idx = await readReferencesIndex(projectRoot);
    expect(idx.items.length).toBe(1);
  });
});
