// Round 5 Track A 桌面后端路由、扩展与 Electron 壳层安全/边界回归测试（全离线、零额度、零个人路径）。
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startShellBridge } from "../electron/bridge.js";
import { auditReleaseDirectory, auditUnpackedRuntime } from "../electron/packaging-audit-core.mjs";
import { probeAndRecoverAfterResume } from "../electron/resume-recovery.js";
import { startServiceChild } from "../electron/service-supervisor.js";
import { createDreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import { createDreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import { createGenerationExtensionRegistry } from "../src/service/extensions/extension-registry.js";
import {
  exportDiagnosticPack,
  formatDiagnosticFileName,
  previewDiagnosticPack,
  validateDiagnosticRedlines,
  type DiagnosticEntryName,
} from "../src/service/log/diagnostic-pack.js";
import { registerRedactedSecret, unregisterRedactedSecret } from "../src/service/log/secret-redactor.js";
import { batchContinuationsPath, mediaReviewPath } from "../src/service/persist/avw-paths.js";
import {
  createFileProposalStore,
  proposalAttachmentRoot,
  ProposalStoreError,
} from "../src/service/persist/proposal-store.js";
import { buildSequenceTableView, sequencePutInputSchema, writeSequenceTable } from "../src/service/project/sequence-store.js";
import { createProjectSession } from "../src/service/project/session.js";
import { handleDeliveryRoutes } from "../src/service/routes/delivery-routes.js";
import { handleGenerationRoutes } from "../src/service/routes/generation-routes.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { MAX_PROVIDER_RESPONSE_BYTES } from "../src/service/settings/provider-fetch.js";
import {
  continueContinuationBatchGate,
  dedupeSignatureOf,
  previewAiGenerationGate,
  submitAiGenerationGate,
  type AiGateHost,
} from "../src/service/tasks/ai-generation-gate.js";
import {
  getContinuationBatch,
  listContinuationBatches,
  upsertContinuationBatch,
} from "../src/service/tasks/continuations.js";
import { runExport } from "../src/service/tasks/export.js";
import { runHealthCheck, TaskCancelledError } from "../src/service/tasks/health-check.js";
import { rebuildLedgerProjection } from "../src/service/tasks/ledger-projection.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { rebuildTaskProjection } from "../src/service/tasks/task-projection.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const tempDirs: string[] = [];
const e8Fixtures: E8Fixture[] = [];
const serversToClose: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir"): Promise<boolean> {
  try {
    await symlink(target, linkPath, process.platform === "win32" && type === "dir" ? "junction" : type);
    return true;
  } catch {
    return false;
  }
}

function makeAiGateHost(projectRoot: string): AiGateHost {
  const now = new Date().toISOString();
  return {
    projectRoot,
    listTasks: () => [],
    getTask: () => null,
    cancelTask: async () => ({ ok: false, error: { code: "not-found", message: "missing" } }),
    prepareGenerationBatch: async () => ({
      ok: true,
      data: {
        id: "snap-r5",
        fingerprint: "fp-r5",
        totalCount: 1,
        items: [],
        concurrencyLimit: 2,
        pricingUpdatedAt: now,
        createdAt: now,
      } as never,
    }),
    authorizeGenerationBatch: async () => ({
      ok: true,
      data: { batchId: "b-r5", authorizationId: "auth-r5", tasks: [] },
    }),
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
}

function invokeRoute(
  handler: (ctx: {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    pathname: string;
    method: string;
    session: ReturnType<typeof createProjectSession>;
    logsDirectory: string | null;
    servicePort: number | null;
  }) => Promise<boolean>,
  options: {
    method: string;
    pathname: string;
    body?: string;
    session: ReturnType<typeof createProjectSession>;
  },
): Promise<{ status: number; json: Record<string, unknown>; handled: boolean }> {
  const req = new EventEmitter() as IncomingMessage;
  req.method = options.method;
  req.url = options.pathname;
  req.headers = { "content-type": "application/json" };
  req.aborted = false;
  req.destroyed = false;
  Object.defineProperty(req, "readableEnded", { value: false, configurable: true });
  req.complete = true;
  (req as unknown as { pause: () => void; resume: () => void }).pause = () => undefined;
  (req as unknown as { pause: () => void; resume: () => void }).resume = () => undefined;

  let statusCode = 200;
  let rawOut = "";
  const headers = new Map<string, string>();
  const res = {
    writableEnded: false,
    destroyed: false,
    get statusCode() {
      return statusCode;
    },
    set statusCode(val: number) {
      statusCode = val;
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawOut += chunk.toString();
      (this as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const promise = handler({
    req,
    res,
    url: new URL(`http://127.0.0.1:4321${options.pathname}`),
    pathname: options.pathname,
    method: options.method,
    session: options.session,
    logsDirectory: null,
    servicePort: 4321,
  });

  queueMicrotask(() => {
    if (options.body !== undefined) {
      req.emit("data", Buffer.from(options.body, "utf8"));
    }
    req.emit("end");
  });

  return promise.then((handled) => ({
    status: statusCode,
    json: rawOut ? (JSON.parse(rawOut) as Record<string, unknown>) : {},
    handled,
  }));
}

function makeLibTvTestPlatform(fetchImpl: typeof fetch) {
  return createLibTvGenerationPlatform({
    getConfig: () => ({
      activePlatform: "libtv",
      accountBaseUrl: "https://example.invalid",
      canvasBaseUrl: "https://example.invalid",
      canvasId: "canvas-r5",
      allowInsecureLocalHttp: false,
    }),
    getCredentials: () => ({
      credentials: {
        usertoken: "tok-r5-secret-value-1234",
        useruuid: "uuid-r5-test",
        webid: "web-r5-test",
      },
      error: null,
    }),
    fetchImpl,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (serversToClose.length > 0) {
    await serversToClose.pop()?.().catch(() => undefined);
  }
  while (e8Fixtures.length > 0) {
    e8Fixtures.pop()?.cleanup();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 5 Track A: P0 fixes", () => {
  it("P0-1: postCanvasJson maps body-read overflow, reset, and abort; downloadVerifiedArtifact handles abort & redacted stream error", async () => {
    const baseSubmitInput = {
      projectRoot: "/tmp/proj-r5",
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "测试画面",
      scenario: "success" as const,
    };

    // 1) body-read exceeds MAX_PROVIDER_RESPONSE_BYTES -> uncertain on submit, invalid-response on poll
    const makeOverflowFetch = (): typeof fetch => async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_PROVIDER_RESPONSE_BYTES + 16));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    };
    const overflowPlatform = makeLibTvTestPlatform(makeOverflowFetch());
    await expect(overflowPlatform.submit(baseSubmitInput)).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      httpStatus: 502,
      uncertainSubmission: true,
    });
    await expect(overflowPlatform.lookupByIdempotencyKey!("idem-overflow-poll")).rejects.toMatchObject({
      code: "generation-invalid-response",
      httpStatus: 502,
    });

    // 2) body-read ECONNRESET during submit -> uncertainSubmission: true
    const resetPlatform = makeLibTvTestPlatform(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const err = new Error("socket hang up tok-r5-secret-value-1234") as Error & { code?: string };
          err.code = "ECONNRESET";
          controller.error(err);
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    await expect(resetPlatform.submit(baseSubmitInput)).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      uncertainSubmission: true,
    });

    // 3) U-150: in-flight submit body-read abort after HTTP request dispatched -> uncertainSubmission: true;
    // pre-dispatch abort -> TaskCancelledError
    const preAbortCtrl = new AbortController();
    preAbortCtrl.abort();
    const preAbortPlatform = makeLibTvTestPlatform(async () => new Response(null, { status: 200 }));
    await expect(preAbortPlatform.submit(baseSubmitInput, preAbortCtrl.signal)).rejects.toBeInstanceOf(TaskCancelledError);

    const abortCtrl = new AbortController();
    const abortPlatform = makeLibTvTestPlatform(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          abortCtrl.abort();
          controller.error(new DOMException("Aborted", "AbortError"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    await expect(abortPlatform.submit(baseSubmitInput, abortCtrl.signal)).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      uncertainSubmission: true,
    });

    // 4) downloadVerifiedArtifact stream error redacts secret; abort throws TaskCancelledError
    const dlErrorPlatform = makeLibTvTestPlatform(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("failed with tok-r5-secret-value-1234"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "image/png" } });
    });
    await expect(dlErrorPlatform.downloadFromUrl!("https://example.invalid/a.png")).rejects.not.toThrow(
      /tok-r5-secret-value-1234/u,
    );

    const dlAbortCtrl = new AbortController();
    const dlAbortPlatform = makeLibTvTestPlatform(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          dlAbortCtrl.abort();
          controller.error(new Error("aborted"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "image/png" } });
    });
    await expect(
      dlAbortPlatform.downloadFromUrl!("https://example.invalid/b.png", dlAbortCtrl.signal),
    ).rejects.toBeInstanceOf(TaskCancelledError);
  });

  it("P0-2: runExport blocks symlink export root and writes instructions atomically via junction project root", async () => {
    const fx = await createE8Fixture("r5-p0-2");
    e8Fixtures.push(fx);
    await writeVideoCandidate(fx.projectRoot, "镜头-001", { version: 1, seconds: 2, reviewStatus: "accepted" });
    await writeSequenceTable(
      fx.projectRoot,
      sequencePutInputSchema.parse({
        segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"] }],
      }),
    );
    const seq = await buildSequenceTableView(fx.projectRoot);
    expect(seq.ok).toBe(true);
    if (!seq.ok) return;

    // 1) export root as symlink/junction pointing outside projectRoot -> export-path-unsafe
    const outsideDir = await makeTempDir("avw-r5-export-out-");
    const exportLink = path.join(fx.projectRoot, "导出");
    const linked = await tryCreateSymlink(outsideDir, exportLink, "dir");
    if (linked) {
      const blocked = await runExport({
        projectRoot: fx.projectRoot,
        input: { sequenceFingerprint: seq.view.sequenceFingerprint!, routes: ["cross-platform"] },
        signal: new AbortController().signal,
        onStageUpdate: () => undefined,
        draftGenerator: createFakeDraftGenerator().generator,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error.code).toBe("export-path-unsafe");
      await rm(exportLink, { recursive: true, force: true });
    }

    // 2) junction-mounted project root still exports cleanly and writes 01_粗剪顺序说明.md
    const aliasParent = await makeTempDir("avw-r5-export-alias-");
    const junction = path.join(aliasParent, "proj-link");
    const rootLinked = await tryCreateSymlink(path.dirname(fx.projectRoot), junction, "dir");
    const targetRoot = rootLinked ? path.join(junction, path.basename(fx.projectRoot)) : fx.projectRoot;
    const okRes = await runExport({
      projectRoot: targetRoot,
      input: { sequenceFingerprint: seq.view.sequenceFingerprint!, routes: ["cross-platform"] },
      signal: new AbortController().signal,
      onStageUpdate: () => undefined,
      draftGenerator: createFakeDraftGenerator().generator,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(existsSync(okRes.data.instructionsPath)).toBe(true);
    }
    if (rootLinked) await rm(junction, { recursive: true, force: true }).catch(() => undefined);
  });

  it("P0-3: /api/media/ingest rejects symlink targets and ancestor directories of projectRoot", async () => {
    const fx = await createE8Fixture("r5-p0-3");
    e8Fixtures.push(fx);
    const session = createProjectSession({});
    const opened = await session.openProject(fx.projectRoot);
    expect(opened.ok).toBe(true);

    // ancestor directory of projectRoot in batch mode
    const parentRes = await invokeRoute(handleGenerationRoutes, {
      method: "POST",
      pathname: "/api/media/ingest",
      session,
      body: JSON.stringify({
        mode: "batch",
        sourceDir: path.dirname(fx.projectRoot),
        dryRun: true,
      }),
    });
    expect(parentRes.status).toBe(400);
    expect(parentRes.json.ok).toBe(false);

    // symlink sourceDir
    const outsideDir = await makeTempDir("avw-r5-ingest-out-");
    const linkDir = path.join(await makeTempDir("avw-r5-ingest-lnk-"), "linked");
    if (await tryCreateSymlink(outsideDir, linkDir, "dir")) {
      const symRes = await invokeRoute(handleGenerationRoutes, {
        method: "POST",
        pathname: "/api/media/ingest",
        session,
        body: JSON.stringify({
          mode: "batch",
          sourceDir: linkDir,
          dryRun: true,
        }),
      });
      expect(symRes.status).toBe(400);
      expect(symRes.json.ok).toBe(false);
    }
  });

  it("P0-4: dreamina downloadResourceToBuffer rejects reportedPath outside tempDir and symlinks", async () => {
    const outsideDir = await makeTempDir("avw-r5-dm-out-");
    const outsideFile = path.join(outsideDir, "secret.png");
    await writeFile(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const outsidePlatform = createDreaminaGenerationPlatform({
      runner: {
        resourceDownload: async () => ({ ok: true, data: { outputPath: outsideFile } }),
      } as never,
    });
    await expect(outsidePlatform.downloadFromUrl!("dreamina-resource://c1/r1")).rejects.toThrow(/越出|普通文件|拒绝/u);

    const symPlatform = createDreaminaGenerationPlatform({
      runner: {
        resourceDownload: async (input: { outputPath: string }) => {
          const ok = await tryCreateSymlink(outsideFile, input.outputPath, "file");
          if (!ok) {
            await writeFile(input.outputPath, Buffer.alloc(0));
            return { ok: true, data: { outputPath: path.dirname(input.outputPath) } };
          }
          return { ok: true, data: { outputPath: input.outputPath } };
        },
      } as never,
    });
    await expect(symPlatform.downloadFromUrl!("dreamina-resource://c1/r2")).rejects.toThrow(/普通文件|越出|拒绝/u);
  });
});

describe("Round 5 Track A: P1 fixes", () => {
  it("P1-1: dispatchAuthorizedGeneration forwards targetOutputDir inside extraParams", async () => {
    const settingsDir = await makeTempDir("avw-r5-p1-1-");
    const settings = createSettingsRuntime({ directory: settingsDir });
    const savedSettings = await settings.save({
      writeMode: "approval",
      generationExtension: { enabled: true, provider: "mock" },
    });
    expect(savedSettings.ok).toBe(true);
    let capturedExtra: Record<string, unknown> | undefined;
    const registry = createGenerationExtensionRegistry({
      settings,
      getProjectContext: () => ({
        projectRoot: settingsDir,
        tasks: {
          dispatchExtensionTask: async (input: { extraParams?: Record<string, unknown> }) => {
            capturedExtra = input.extraParams;
            return { ok: true, data: { task: { id: "t-1", state: "queued" }, estimatedCredits: 0 } };
          },
        } as never,
      }),
    });
    const receipt = await registry.dispatchAuthorizedGeneration({
      projectRoot: settingsDir,
      modality: "image",
      targetId: "镜头-001",
      prompt: "测试",
      authorized: true,
      authorizedBy: "creator",
      targetOutputDir: "assets/library/drafts",
    } as never);
    expect(receipt.accepted).toBe(true);
    expect(capturedExtra?.targetOutputDir).toBe("assets/library/drafts");

    capturedExtra = undefined;
    const strippedReceipt = await registry.dispatchAuthorizedGeneration({
      projectRoot: settingsDir,
      modality: "image",
      targetId: "镜头-001",
      prompt: "测试",
      authorized: true,
      authorizedBy: "creator",
      params: { targetOutputDir: "../evil" },
    });
    expect(strippedReceipt.accepted).toBe(true);
    expect(Object.hasOwn(capturedExtra ?? {}, "targetOutputDir")).toBe(false);
  });

  it("P1-2: preview validates prompt/objectId, dedupeSignatureOf survives non-strings, continuation pauses on invalid media-review", async () => {
    const fx = await createE8Fixture("r5-p1-2");
    e8Fixtures.push(fx);
    const host = makeAiGateHost(fx.projectRoot);

    const badPreview = await previewAiGenerationGate(host, {
      items: [{ category: "keyframe", objectId: "   ", prompt: "" }],
    });
    expect(badPreview.ok).toBe(true);
    if (badPreview.ok) {
      expect(badPreview.data.valid).toBe(false);
      expect(badPreview.data.errors.some((e) => e.includes("提示词"))).toBe(true);
      expect(badPreview.data.errors.some((e) => e.includes("objectId"))).toBe(true);
    }

    const nonStringSig = dedupeSignatureOf({
      objectId: undefined as unknown as string,
      category: "keyframe",
      purpose: "关键帧-01",
      prompt: null as unknown as string,
    });
    expect(nonStringSig).toMatch(/^[0-9a-f]{64}$/u);

    const badSubmit = await submitAiGenerationGate(host, {
      items: [{ category: "keyframe", objectId: undefined as unknown as string, purpose: "p", prompt: null as unknown as string, count: 1, references: [] }],
      authorizedBy: "ai",
    } as never);
    expect(badSubmit.ok).toBe(false);

    // Corrupt media-review.json + active continuation with enqueuedTaskIds -> pause safely
    const reviewFile = mediaReviewPath(fx.projectRoot);
    await mkdir(path.dirname(reviewFile), { recursive: true });
    await writeFile(reviewFile, "{bad-json", "utf8");
    const now = new Date().toISOString();
    await upsertContinuationBatch(fx.projectRoot, {
      batchId: "batch-r5-invalid-review",
      mode: "first-two",
      status: "active",
      authorizedBy: "creator",
      initiator: "creator",
      totalCount: 2,
      enqueuedTaskIds: ["t-prev-1"],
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
      createdAt: now,
      updatedAt: now,
    });
    const contRes = await continueContinuationBatchGate(host, {
      batchId: "batch-r5-invalid-review",
      action: "next-two",
    });
    expect(contRes.ok).toBe(false);
    if (!contRes.ok) {
      expect(contRes.error.code).toBe("continuation-paused");
    }
  });

  it("P1-3: canvas create rejects leading '-', maps non-corrupt errors to 400, forbids NUL prompt, and catches sync spawn errors", async () => {
    const fx = await createE8Fixture("r5-p1-3");
    e8Fixtures.push(fx);
    const session = createProjectSession({});
    const savedExt = await session.settings.save({
      writeMode: "approval",
      generationExtension: { enabled: true, provider: "dreamina" },
    });
    expect(savedExt.ok).toBe(true);
    await session.openProject(fx.projectRoot);

    const dashTitleRes = await invokeRoute(handleGenerationRoutes, {
      method: "POST",
      pathname: "/api/extensions/generation/dreamina/canvas/bind",
      session,
      body: JSON.stringify({ action: "create", title: "--bad-flag" }),
    });
    expect(dashTitleRes.status).toBe(400);

    const dreamina = session.generationExtension.getDreaminaPlatform();
    const origCreate = dreamina.createAndBindProjectCanvas;
    registerRedactedSecret("tok-r5-secret-value-1234");
    dreamina.createAndBindProjectCanvas = async () => {
      throw new Error("boom with tok-r5-secret-value-1234");
    };
    try {
      const errRes = await invokeRoute(handleGenerationRoutes, {
        method: "POST",
        pathname: "/api/extensions/generation/dreamina/canvas/bind",
        session,
        body: JSON.stringify({ action: "create", title: "正常标题" }),
      });
      expect(errRes.status).toBe(400);
      expect(errRes.json.ok).toBe(false);
      expect(JSON.stringify(errRes.json)).not.toContain("tok-r5-secret-value-1234");
    } finally {
      dreamina.createAndBindProjectCanvas = origCreate;
      unregisterRedactedSecret("tok-r5-secret-value-1234");
    }

    const nulQuoteRes = await invokeRoute(handleGenerationRoutes, {
      method: "POST",
      pathname: "/api/extensions/generation/quote",
      session,
      body: JSON.stringify({
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "hello\0world",
      }),
    });
    expect(nulQuoteRes.status).toBe(400);

    const runner = createDreaminaCliRunner({ getCliPath: () => process.execPath });
    expect(() =>
      runner.nodeCreateDraft({
        projectId: "c1",
        mediaType: "image",
        mode: "t2i",
        prompt: "bad\0prompt",
      }),
    ).toThrow(/空字符/u);

    // Sync spawn error via NUL byte in argv (triggers synchronous ERR_INVALID_ARG_VALUE in spawn)
    registerRedactedSecret("tok-r5-sync-spawn-secret");
    try {
      const spawnRes = await runner.runRaw(["bad\0tok-r5-sync-spawn-secret"]);
      expect(spawnRes.ok).toBe(false);
      expect(spawnRes.exitKind).toBe("spawn-error");
      expect(spawnRes.errorMessage).not.toContain("tok-r5-sync-spawn-secret");
    } finally {
      unregisterRedactedSecret("tok-r5-sync-spawn-secret");
    }
  });

  it("P1-4: /api/publish/cover/generate returns HTTP 400 for unknown libtv model", async () => {
    const fx = await createE8Fixture("r5-p1-4");
    e8Fixtures.push(fx);
    const session = createProjectSession({});
    await session.settings.save({
      generationPlatform: { activePlatform: "libtv" },
      generationExtension: { enabled: false, activePlatform: "mock" },
    } as never);
    await session.openProject(fx.projectRoot);
    if (session.tasks) {
      session.tasks.getExtensionPlatformStatus = () => ({
        extensionEnabled: false,
        activePlatform: "mock",
        effectivePlatform: "libtv",
      }) as never;
    }
    const res = await invokeRoute(handleDeliveryRoutes, {
      method: "POST",
      pathname: "/api/publish/cover/generate",
      session,
      body: JSON.stringify({ orientation: "16:9", model: "no-such-model-xyz" }),
    });
    expect(res.status).toBe(400);
    expect(res.json.ok).toBe(false);
  });

  it("P1-5: proposal-store rejects invalid/traversal ids in proposalAttachmentRoot and findRecord", async () => {
    const projectRoot = await makeTempDir("avw-r5-p1-5-");
    expect(() => proposalAttachmentRoot(projectRoot, "../escape", "pending")).toThrow(ProposalStoreError);
    const store = createFileProposalStore(projectRoot);
    expect(await store.get("../escape")).toBeNull();
    await expect(store.transition("../escape", "archived")).rejects.toMatchObject({ code: "not_found" });
    await expect(store.update("../escape", (r) => r)).rejects.toMatchObject({ code: "not_found" });
  });

  it("P1-6: packaging-audit-core checks case-insensitive forbidden paths, scans resources/, detects Chinese usernames, and handles symlinks", async () => {
    const dir = await makeTempDir("avw-r5-p1-6-");
    await mkdir(path.join(dir, "resources", "custom"), { recursive: true });
    await mkdir(path.join(dir, "resources", "TESTS"), { recursive: true });
    await writeFile(path.join(dir, "resources", "TESTS", "BAD.TS"), "ok", "utf8");
    const usersWord = "Us" + "ers";
    const homeWord = "ho" + "me";
    await writeFile(
      path.join(dir, "resources", "custom", "leak.txt"),
      `path=C:\\${usersWord}\\张三\\secret`,
      "utf8",
    );
    await writeFile(
      path.join(dir, "resources", "custom", "safe.txt"),
      [
        `ok=C:\\${usersWord}\\示例\\file.txt`,
        `ok2=C:\\${usersWord}\\用户名\\file.txt`,
        `ok3=C:\\${usersWord}\\%USERNAME%\\a.txt`,
        `ok4=/${homeWord}/$USER/a`,
        `ok5=/${usersWord}/\${USER}/a`,
      ].join("\n"),
      "utf8",
    );
    const brokenLink = path.join(dir, "resources", "broken-link.txt");
    await tryCreateSymlink(path.join(dir, "does-not-exist"), brokenLink, "file");

    const audit = await auditReleaseDirectory(dir, {
      requireReleaseResources: false,
      requireLicenses: false,
      requireFfmpegConfig: true,
    });
    expect(audit.problems.some((p) => p.includes("TESTS/BAD.TS"))).toBe(true);
    expect(audit.problems.some((p) => p.includes("leak.txt"))).toBe(true);
    expect(audit.problems.some((p) => p.includes("safe.txt"))).toBe(false);
    if (existsSync(brokenLink) || (await readdir(path.join(dir, "resources"))).includes("broken-link.txt")) {
      expect(audit.problems.some((p) => p.includes("broken-link.txt"))).toBe(true);
    }

    const simpleAudit = await auditUnpackedRuntime(dir);
    expect(simpleAudit.problems.some((p) => p.includes("TESTS/BAD.TS"))).toBe(true);
  });

  it("P1-7: probeAndRecoverAfterResume evaluates port callback after sleep delay", async () => {
    let port = 10001;
    let probedPort = 0;
    const outcome = await probeAndRecoverAfterResume({
      port: () => port,
      delayMs: 10,
      sleep: async () => {
        port = 20002;
      },
      probeHealth: async (p) => {
        probedPort = p;
        return true;
      },
      restartService: async () => undefined,
    });
    expect(outcome).toEqual({ healthy: true, recovered: false });
    expect(probedPort).toBe(20002);
  });

  it("P1-8: exportDiagnosticPack blocks symlinked diagnostics dir and settingsDirectory into projectRoot, and catches write failure", async () => {
    const projectRoot = await makeTempDir("avw-r5-p1-8-proj-");
    const settingsDir = await makeTempDir("avw-r5-p1-8-set-");
    const diagLink = path.join(settingsDir, "diagnostics");
    if (await tryCreateSymlink(projectRoot, diagLink, "dir")) {
      const res = await exportDiagnosticPack({
        settingsDirectory: settingsDir,
        projectRoot,
        logsDirectory: null,
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("diagnostic-path-unsafe");
      await rm(diagLink, { recursive: true, force: true });
    }

    // settingsDir symlink pointing into projectRoot when diagnostics/ doesn't exist yet
    const nestedInProj = path.join(projectRoot, "nested-cfg");
    await mkdir(nestedInProj, { recursive: true });
    const aliasSettings = path.join(await makeTempDir("avw-r5-p1-8-alias-"), "cfg-link");
    if (await tryCreateSymlink(nestedInProj, aliasSettings, "dir")) {
      const res = await exportDiagnosticPack({
        settingsDirectory: aliasSettings,
        projectRoot,
        logsDirectory: null,
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("diagnostic-path-unsafe");
    }

    // Obstruct diagnostics path with a regular file -> diagnostic-path-unsafe (no unhandled throw)
    const obstructedSettings = await makeTempDir("avw-r5-p1-8-obs-");
    await writeFile(path.join(obstructedSettings, "diagnostics"), "not-a-dir", "utf8");
    const obsRes = await exportDiagnosticPack({
      settingsDirectory: obstructedSettings,
      projectRoot,
      logsDirectory: null,
    });
    expect(obsRes.ok).toBe(false);
    expect(obsRes.error?.code).toBe("diagnostic-path-unsafe");

    // Pre-create target zip path as a directory so atomicWriteFile throws target-is-directory inside try/catch
    const writeFailSettings = await makeTempDir("avw-r5-p1-8-wf-");
    const fixedNow = new Date(2026, 11, 19, 12, 0, 0);
    const blockedZip = path.join(writeFailSettings, "diagnostics", formatDiagnosticFileName(fixedNow));
    await mkdir(blockedZip, { recursive: true });
    const writeFailRes = await exportDiagnosticPack({
      settingsDirectory: writeFailSettings,
      projectRoot,
      logsDirectory: null,
      now: () => fixedNow,
    });
    expect(writeFailRes.ok).toBe(false);
    expect(writeFailRes.error?.code).toBe("target-is-directory");
  });

  it("P1-9: /api/health-check delegates body parsing to readEmptyJsonObjectBody", async () => {
    const fx = await createE8Fixture("r5-p1-9");
    e8Fixtures.push(fx);
    const session = createProjectSession({});
    await session.openProject(fx.projectRoot);

    const badJson = await invokeRoute(handleGenerationRoutes, {
      method: "POST",
      pathname: "/api/health-check",
      session,
      body: "{bad",
    });
    expect(badJson.status).toBe(400);

    const nonEmptyObj = await invokeRoute(handleGenerationRoutes, {
      method: "POST",
      pathname: "/api/health-check",
      session,
      body: JSON.stringify({ extra: 1 }),
    });
    expect(nonEmptyObj.status).toBe(400);
  });
});

describe("Round 5 Track A: P2 fixes", () => {
  it("P2-1: continuations reads stay zero-write on corrupt JSON; upsert backs up raw bytes to .corrupt-*.bak", async () => {
    const projectRoot = await makeTempDir("avw-r5-p2-1-");
    const storePath = batchContinuationsPath(projectRoot);
    await mkdir(path.dirname(storePath), { recursive: true });
    await writeFile(storePath, "{corrupt-continuations", "utf8");

    expect(await listContinuationBatches(projectRoot)).toEqual([]);
    expect(await getContinuationBatch(projectRoot, "b1")).toBeNull();
    const beforeFiles = await readdir(path.dirname(storePath));
    expect(beforeFiles.some((f) => f.includes(".corrupt-"))).toBe(false);

    const now = new Date().toISOString();
    await upsertContinuationBatch(projectRoot, {
      batchId: "b-new",
      mode: "all",
      status: "active",
      authorizedBy: "creator",
      initiator: "creator",
      totalCount: 0,
      enqueuedTaskIds: [],
      remainingItems: [],
      concurrencyLimit: 1,
      createdAt: now,
      updatedAt: now,
    });
    const afterFiles = await readdir(path.dirname(storePath));
    const bak = afterFiles.find((f) => f.startsWith("batch-continuations.json.corrupt-") && f.endsWith(".bak"));
    expect(bak).toBeDefined();
    expect(await readFile(path.join(path.dirname(storePath), bak!), "utf8")).toBe("{corrupt-continuations");

    // Non-ENOENT read error (EISDIR) must reject upsertContinuationBatch instead of silently overwriting
    const eisDirProj = await makeTempDir("avw-r5-p2-1-eisdir-");
    await mkdir(batchContinuationsPath(eisDirProj), { recursive: true });
    await expect(
      upsertContinuationBatch(eisDirProj, {
        batchId: "b-eisdir",
        mode: "all",
        status: "active",
        authorizedBy: "creator",
        initiator: "creator",
        totalCount: 0,
        enqueuedTaskIds: [],
        remainingItems: [],
        concurrencyLimit: 1,
        createdAt: now,
        updatedAt: now,
      }),
    ).rejects.toThrow();
  });

  it("P2-2: diagnostic-pack sanitizes object keys and detects PEM/basic-auth/signed-URL query secrets", async () => {
    const fakeKey = "sk-" + "abcdefgh123456";
    const fakePem = "-----BEGIN " + "PRIVATE KEY-----\nabc\n-----END " + "PRIVATE KEY-----";
    const fakeDsaPem = "-----BEGIN " + "DSA PRIVATE KEY-----\nabc";
    const fakeEncPem = "-----BEGIN " + "ENCRYPTED PRIVATE KEY-----\nabc";
    const fakePgpPem = "-----BEGIN " + "PGP PRIVATE KEY-----\nabc";
    const fakeBasicUrl = "https://" + "alice:pass123" + "@example.invalid/a";
    const redactedBasicUrl = "https://[凭据已隐藏]:[凭据已隐藏]@example.invalid/a";
    const fakeSigned = "https://example.invalid/a?X-Amz-Signature=deadbeef&refresh_token=abc123";
    const makeFiles = (logLine: string): ReadonlyArray<{ name: DiagnosticEntryName; content: string }> => [
      { name: "脱敏运行日志.jsonl", content: logLine },
      { name: "最近崩溃摘要.json", content: "{}" },
      { name: "环境与模型连通自检摘要.json", content: "{}" },
      { name: "最近任务状态码摘要.json", content: "{}" },
    ];
    expect(validateDiagnosticRedlines(makeFiles(fakePem)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
    expect(validateDiagnosticRedlines(makeFiles(fakeDsaPem)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
    expect(validateDiagnosticRedlines(makeFiles(fakeEncPem)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
    expect(validateDiagnosticRedlines(makeFiles(fakePgpPem)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
    expect(validateDiagnosticRedlines(makeFiles(fakeBasicUrl)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
    expect(validateDiagnosticRedlines(makeFiles(redactedBasicUrl)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(true);
    expect(validateDiagnosticRedlines(makeFiles(fakeSigned)).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);
    expect(validateDiagnosticRedlines(makeFiles(JSON.stringify({ [fakeKey]: "ok" }))).find((c) => c.id === "no-plaintext-secrets")?.passed).toBe(false);

    const logsDir = await makeTempDir("avw-r5-p2-2-logs-");
    await writeFile(
      path.join(logsDir, "application.jsonl"),
      `${JSON.stringify({ details: { [fakeKey]: "value" } })}\n`,
      "utf8",
    );
    const preview = await previewDiagnosticPack({ logsDirectory: logsDir });
    expect(preview.ok).toBe(true);
    expect(preview.entries[0]?.preview).not.toContain(fakeKey);
    expect(preview.entries[0]?.preview).toContain("[凭据已隐藏]");
  });

  it("P2-3: bridge falls back to sequential projectRequestSequence on invalid projectRequestId", async () => {
    const seenHeaders: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      seenHeaders.push(req.headers["x-avw-project-switch-order"] as string | undefined);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    serversToClose.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const bridge = await startShellBridge({
      serviceHandle: {
        port,
        tokenSource: "internal",
        getToken: () => "tok",
        close: async () => undefined,
      },
    });
    await bridge.apiRequest("POST", "/api/project/open", {}, 0);
    await bridge.apiRequest("POST", "/api/project/open", {}, -5);
    await bridge.apiRequest("POST", "/api/project/open", {}, Number.NaN);
    await bridge.apiRequest("POST", "/api/project/open", {}, 1.5);
    await bridge.apiRequest("POST", "/api/project/open", {}, "99" as unknown as number);
    await bridge.apiRequest("POST", "/api/project/open", {}, Number.MAX_SAFE_INTEGER);
    await bridge.apiRequest("POST", "/api/project/open", {}, 10);
    expect(seenHeaders).toEqual(["1", "2", "3", "4", "5", "6", "10"]);
  });

  it("P2-4: service-supervisor decodes split multi-byte UTF-8 stderr chunks cleanly", async () => {
    const dir = await makeTempDir("avw-r5-p2-4-");
    const script = path.join(dir, "utf8-stderr.mjs");
    await writeFile(
      script,
      `
const msg = Buffer.from("端口占用 EADDRINUSE 中文测试\\n", "utf8");
const split = msg.indexOf(Buffer.from("中", "utf8")) + 1;
process.stderr.write(msg.subarray(0, split));
setTimeout(() => {
  process.stderr.write(msg.subarray(split));
  setTimeout(() => process.exit(1), 20);
}, 20);
      `,
      "utf8",
    );
    await expect(startServiceChild({ childScript: script, readyTimeoutMs: 5_000 })).rejects.toThrow(
      /EADDRINUSE|中文测试/u,
    );
    await expect(startServiceChild({ childScript: script, readyTimeoutMs: 5_000 })).rejects.not.toThrow(/\uFFFD/u);
  });

  it("P2-5: runHealthCheck marks running stage as failed and calls onStageUpdate on error", async () => {
    const projectRoot = await makeTempDir("avw-r5-p2-5-");
    const updates: Array<{ statuses: string[]; hint: string }> = [];
    let firstCall = true;
    const res = await runHealthCheck({
      projectRoot,
      signal: new AbortController().signal,
      onStageUpdate: (stages, hint) => {
        if (firstCall) {
          firstCall = false;
          throw new Error("boom-mid-stage");
        }
        updates.push({ statuses: stages.map((s) => s.status), hint });
      },
    });
    expect(res.ok).toBe(false);
    const last = updates.at(-1);
    expect(last?.statuses.some((s) => s === "failed")).toBe(true);
    expect(last?.statuses.some((s) => s === "running")).toBe(false);
    expect(last?.hint).toBe("体检执行失败");
  });

  it("P2-6: ledger-projection and task-projection guard prototype keys with Object.hasOwn", async () => {
    const projectRoot = await makeTempDir("avw-r5-p2-6-");
    const avwDir = path.join(projectRoot, ".cranefilm");
    await mkdir(avwDir, { recursive: true });
    await writeFile(
      path.join(avwDir, "generation-ledger.jsonl"),
      `${JSON.stringify({
        kind: "ledger",
        row: {
          taskId: "t1",
          objectId: "镜头-001",
          category: "keyframe",
          platform: "mock",
          status: "toString",
          costKind: "simulated",
          estimatedAmount: 1,
          simulatedAmount: 1,
          settlement: "simulated",
          at: new Date().toISOString(),
        },
      })}\n`,
      "utf8",
    );
    const ledgerReceipt = await rebuildLedgerProjection(projectRoot);
    expect(ledgerReceipt.ok).toBe(true);
    const ledgerMd = await readFile(path.join(avwDir, "generation-ledger.md"), "utf8");
    expect(ledgerMd).toContain("状态：未验证");
    expect(ledgerMd).not.toContain("[native code]");

    await writeFile(
      path.join(avwDir, "tasks.jsonl"),
      `${JSON.stringify({
        id: "t-proto",
        at: new Date().toISOString(),
        type: "generation",
        state: "finished",
        lifecycleState: "constructor",
        recovery: "toString",
        stages: [{ name: "s1", status: "valueOf" }],
      })}\n`,
      "utf8",
    );
    const taskReceipt = await rebuildTaskProjection(projectRoot);
    expect(taskReceipt.ok).toBe(true);
    const taskMd = await readFile(path.join(avwDir, "tasks.md"), "utf8");
    expect(taskMd).toContain("状态：已结束");
    expect(taskMd).toContain("- s1：未验证");
    expect(taskMd).toContain("恢复状态未验证");
    expect(taskMd).not.toContain("[native code]");
  });
});
