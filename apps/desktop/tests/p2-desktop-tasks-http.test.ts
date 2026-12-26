// Stage 3 Wave C3 (S3-8) regression tests: U-150, U-151, U-152, U-153, U-154, U-155, U-156.
// Zero real paid generation calls; all external endpoints are local stubs or in-memory mocks.
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { createDreaminaCliRunner, type DreaminaCliExecutionResult, type DreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import { createDreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import {
  listRedactedSecrets,
  maskSecretToken,
  redactSecrets,
  registerRedactedSecret,
  unregisterRedactedSecret,
} from "../src/service/log/secret-redactor.js";
import { evaluateAccess, startDesktopService, type RunningService } from "../src/service/main.js";
import { renderCleanCoverPng } from "../src/service/publish/cover-crop.js";
import { BodyReadTimeoutError, readBody, writeJson } from "../src/service/routes/types.js";
import { checkForAppUpdates } from "../src/service/settings/about-and-update.js";
import {
  LIBTV_READONLY_ACCOUNT_LIST_PATH,
  LIBTV_READONLY_PROJECT_LIST_PATH,
  testLibTvConnection,
  validateLibTvEndpointUrl,
} from "../src/service/settings/libtv-connection.js";
import { createAesGcmSecretCodec, createRemoteSecretCodec, type SecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { taskLedgerRow } from "../src/service/tasks/generation-facts.js";
import { TaskCancelledError } from "../src/service/tasks/health-check.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager, type TaskManager } from "../src/service/tasks/manager.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import {
  GenerationPlatformHttpError,
  type GenerationJobSnapshot,
  type GenerationPlatform,
} from "../src/service/tasks/platform-types.js";
import type { TaskView } from "../src/service/tasks/types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const managers: TaskManager[] = [];
const services: RunningService[] = [];
const servers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeFixture(name: string): Promise<string> {
  const fx = await createHealthCheckFixture(name);
  fixtures.push(fx);
  return fx.projectRoot;
}

async function startLocalStubServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function waitUntil(cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`waitUntil timeout: ${label}`);
}

afterEach(async () => {
  for (const svc of services.splice(0).reverse()) {
    await svc.close().catch(() => undefined);
  }
  for (const mgr of managers.splice(0).reverse()) {
    await mgr.close().catch(() => undefined);
  }
  for (const srv of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const fx of fixtures.splice(0).reverse()) {
    fx.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("U-150: post-receipt paused-for-auth cancel & in-flight submit abort billing safety", () => {
  it("cancelling paused-for-auth WITH platformReceipt marks abandoned/unknown, while WITHOUT receipt stays cancelled/not-charged", async () => {
    const projectRoot = await makeFixture("u150-cancel");
    const baseMock = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    let mode: "post-receipt-401" | "pre-receipt-401" = "post-receipt-401";

    const customPlatform: GenerationPlatform = {
      platformId: "mock",
      async submit(input, signal) {
        if (mode === "pre-receipt-401") {
          throw new GenerationPlatformHttpError({
            code: "generation-auth-expired",
            message: "401 before submit",
            httpStatus: 401,
          });
        }
        return baseMock.submit(input, signal);
      },
      async poll() {
        throw new GenerationPlatformHttpError({
          code: "generation-auth-expired",
          message: "401 during poll",
          httpStatus: 401,
        });
      },
      download: (id, signal) => baseMock.download(id, signal),
      lookupByIdempotencyKey: (k, signal) => baseMock.lookupByIdempotencyKey!(k, signal),
      listJobs: () => baseMock.listJobs(),
      ...(baseMock.metrics ? { metrics: () => baseMock.metrics!() } : {}),
    };

    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: customPlatform,
      generationPollIntervalMs: 10,
    });
    managers.push(manager);

    // 1. Post-receipt 401 -> cancelTask must mark abandoned + settlement="unknown"
    const prep1 = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "雨夜巷口", count: 1 }],
    });
    expect(prep1.ok).toBe(true);
    if (!prep1.ok) return;
    const auth1 = await manager.authorizeGenerationBatch({ snapshot: prep1.data, authorized: true, authorizedBy: "测试" });
    expect(auth1.ok).toBe(true);
    if (!auth1.ok) return;
    const task1Id = auth1.data.tasks[0]!.id;
    await waitUntil(() => manager.getTask(task1Id)?.lifecycleState === "paused-for-auth", "task1 paused-for-auth");
    expect(manager.getTask(task1Id)?.platformReceipt).toBeDefined();

    const cancel1 = await manager.cancelTask(task1Id);
    expect(cancel1.ok).toBe(true);
    if (cancel1.ok) {
      expect(cancel1.data.lifecycleState).toBe("abandoned");
      expect(cancel1.data.flags).toContain("abandoned");
      expect(cancel1.data.flags).not.toContain("cancelled");
    }
    const ledger1 = (await manager.generationLedger()).rows.find((row) => row.taskId === task1Id);
    expect(ledger1?.status).toBe("abandoned");
    expect(ledger1?.settlement).toBe("unknown");

    // 2. Pre-receipt 401 -> cancelTask stays cancelled + settlement="not-charged"
    mode = "pre-receipt-401";
    const prep2 = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-02", prompt: "晨雾码头", count: 1 }],
    });
    expect(prep2.ok).toBe(true);
    if (!prep2.ok) return;
    const auth2 = await manager.authorizeGenerationBatch({ snapshot: prep2.data, authorized: true, authorizedBy: "测试" });
    expect(auth2.ok).toBe(true);
    if (!auth2.ok) return;
    const task2Id = auth2.data.tasks[0]!.id;
    await waitUntil(() => manager.getTask(task2Id)?.lifecycleState === "paused-for-auth", "task2 paused-for-auth");
    expect(manager.getTask(task2Id)?.platformReceipt).toBeUndefined();

    const cancel2 = await manager.cancelTask(task2Id);
    expect(cancel2.ok).toBe(true);
    if (cancel2.ok) {
      expect(cancel2.data.lifecycleState).toBe("cancelled");
      expect(cancel2.data.flags).toContain("cancelled");
    }
    const ledger2 = (await manager.generationLedger()).rows.find((row) => row.taskId === task2Id);
    expect(ledger2?.status).toBe("cancelled");
    expect(ledger2?.settlement).toBe("not-charged");
  });

  it("taskLedgerRow marks synthetic cancelled task carrying platformReceipt as settlement='unknown'", () => {
    const binding: Parameters<typeof taskLedgerRow>[1] = {
      batchId: "b-1",
      snapshotFingerprint: "fp-1",
      estimatedAmount: 10,
      itemIndex: 0,
      ordinal: 1,
      concurrencyLimit: 1,
      item: {
        objectId: "镜头-001",
        category: "keyframe",
        purpose: "关键帧-01",
        prompt: "测试",
        count: 1,
        platform: "libtv",
        model: "lib-image-2.6-s",
        references: [],
        scenario: "success",
      },
    };
    const fakeCancelledWithReceipt: TaskView = {
      id: "task-cancelled-receipt",
      type: "generation",
      state: "finished",
      lifecycleState: "cancelled",
      flags: ["cancelled"],
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:01.000Z",
      stages: [],
      platformReceipt: {
        platform: "libtv",
        platformTaskId: "lib-task-999",
        submittedAt: "2026-12-26T00:00:00.500Z",
      },
    };
    const row = taskLedgerRow(fakeCancelledWithReceipt, binding);
    expect(row.status).toBe("cancelled");
    expect(row.settlement).toBe("unknown");
  });

  it("LibTV and Dreamina mid-flight submit aborts produce uncertainSubmission=true while pre-submit aborts stay TaskCancelledError", async () => {
    // LibTV in-flight submit abort
    let releaseFetch!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const libtv = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: "http://127.0.0.1:41999",
        canvasBaseUrl: "http://127.0.0.1:41999",
        canvasId: "canvas-1",
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({
        credentials: { usertoken: "ut-u150-inflight-secret" },
        error: null,
      }),
      fetchImpl: (async (_url, init) => {
        releaseFetch();
        await new Promise<void>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
        });
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      libtv.submit(
        { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01", prompt: "pre-abort", idempotencyKey: "k-pre" },
        preAborted.signal,
      ),
    ).rejects.toBeInstanceOf(TaskCancelledError);

    const midFlight = new AbortController();
    const pendingSubmit = libtv.submit(
      { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01", prompt: "mid-abort", idempotencyKey: "k-mid" },
      midFlight.signal,
    );
    await fetchEntered;
    midFlight.abort();
    await expect(pendingSubmit).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      uncertainSubmission: true,
    });

    // Dreamina in-flight nodeRun abort (issue signed quote first, then abort mid-nodeRun)
    const dmProjectRoot = await makeFixture("u150-dm");
    let nodeRunStarted!: () => void;
    const nodeRunEntered = new Promise<void>((resolve) => {
      nodeRunStarted = resolve;
    });
    const okRes = (data: Record<string, unknown>): DreaminaCliExecutionResult<Record<string, unknown>> => ({
      ok: true,
      exitCode: 0,
      exitKind: "ok",
      envelope: { schemaVersion: "2", ok: true, data },
      data,
      diagnostics: [],
    });
    const fakeRunner = {
      resolveExecutable: () => ({ ok: true as const, executablePath: "dreamina-canvas", source: "path" as const }),
      nodeCreateDraft: async () => okRes({ nodeId: "node-1" }),
      nodeQuote: async () => okRes({ estimatedCredits: 5, minimumCreditCeiling: 5, requiresConfirmation: true, creditUnit: "积分" }),
      nodeConfirm: async () => okRes({ creditToken: "ct_u150_temp_token" }),
      nodeRun: async (input: { signal?: AbortSignal }) => {
        nodeRunStarted();
        await new Promise<void>((resolve) => {
          input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          ok: false,
          exitCode: null,
          exitKind: "error",
          envelope: null,
          data: null,
          errorMessage: "cancelled",
          diagnostics: [],
        } as DreaminaCliExecutionResult;
      },
    } as unknown as DreaminaCliRunner;

    const dreamina = createDreaminaGenerationPlatform({ runner: fakeRunner });
    await dreamina.bindProjectCanvas(dmProjectRoot, { canvasId: "canvas-dm", title: "Test Canvas" });
    const dmQuote = await dreamina.quoteGeneration({
      projectRoot: dmProjectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "即梦在途取消",
      canvasId: "canvas-dm",
    });
    expect(dmQuote.ok).toBe(true);
    expect(dmQuote.quoteId).toBeDefined();

    const dmAbort = new AbortController();
    const dmPromise = dreamina.submit(
      {
        projectRoot: dmProjectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "即梦在途取消",
        canvasId: "canvas-dm",
        idempotencyKey: "dm-mid-1",
        extraParams: {
          quoteId: dmQuote.quoteId,
          draftNodeId: dmQuote.draftNodeId,
          approvedCreditCeiling: dmQuote.minimumCreditCeiling,
        },
      },
      dmAbort.signal,
    );
    dmPromise.catch(() => undefined);
    await nodeRunEntered;
    dmAbort.abort();
    await expect(dmPromise).rejects.toMatchObject({
      code: "generation-submission-uncertain",
      uncertainSubmission: true,
    });
  });
});

describe("U-151: recheckRemoteTask definitive idempotency miss unlocks confirmed retry", () => {
  it("flips failureClass to remote-failed on definitive {found:false} without receipt, and keeps remote-unknown if receipt exists", async () => {
    const projectRoot = await makeFixture("u151-recheck");
    const baseMock = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    let submitCount = 0;

    const platform: GenerationPlatform = {
      platformId: "mock",
      async submit(input, signal) {
        submitCount += 1;
        if (submitCount === 1) {
          throw new GenerationPlatformHttpError({
            code: "generation-submission-uncertain",
            message: "504 submit timeout",
            httpStatus: 504,
            uncertainSubmission: true,
          });
        }
        return baseMock.submit(input, signal);
      },
      poll: (id, signal) => baseMock.poll(id, signal),
      download: (id, signal) => baseMock.download(id, signal),
      async lookupByIdempotencyKey() {
        return { found: false };
      },
      listJobs: () => baseMock.listJobs(),
      ...(baseMock.metrics ? { metrics: () => baseMock.metrics!() } : {}),
    };

    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: platform,
      generationPollIntervalMs: 10,
    });
    managers.push(manager);

    const prep = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "失联重查后重跑", count: 1 }],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await manager.authorizeGenerationBatch({ snapshot: prep.data, authorized: true, authorizedBy: "测试" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    const taskId = auth.data.tasks[0]!.id;
    await waitUntil(() => manager.getTask(taskId)?.lifecycleState === "submission-uncertain", "submission-uncertain");

    const recheck = await manager.recheckRemoteTask(taskId);
    expect(recheck.ok).toBe(true);
    if (recheck.ok) {
      expect(recheck.data.failureClass).toBe("remote-failed");
      expect(recheck.data.result?.ok === false ? recheck.data.result.error.code : "").toBe("remote-not-found");
    }

    const retried = await manager.retryFailedTask(taskId, { confirmed: true, authorizedBy: "测试" });
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      await waitUntil(() => manager.getTask(retried.data.id)?.lifecycleState === "succeeded", "retry succeeded");
    }
  });
});

describe("U-152: Host header DNS-rebinding guard, pre-auth queue rejection, and readBody timeout", () => {
  it("blocks non-loopback Host on /api/health, rejects unauth PUT /api/settings before queue, and enforces readBody timeout", async () => {
    const settingsDir = await makeTempDir("avw-u152-settings-");
    const service = await startDesktopService({
      token: "tok-u152-secret",
      settings: createSettingsRuntime({ directory: settingsDir }),
    });
    services.push(service);

    // 1. Direct evaluateAccess checks (legacy call without host stays allowed; invalid host rejected)
    expect(
      evaluateAccess(
        { method: "GET", path: "/api/health", origin: null, authorization: null },
        { token: "tok", allowedOrigins: [] },
      ),
    ).toEqual({ allowed: true });
    expect(
      evaluateAccess(
        { method: "GET", path: "/api/health", origin: null, authorization: null, host: "attacker.example:12345" },
        { token: "tok", allowedOrigins: [], allowedHosts: ["127.0.0.1:12345"] },
      ),
    ).toEqual({ allowed: false, status: 403, reason: "host not allowed" });

    // 2. Live TCP request with spoofed Host header gets 403 on /api/health
    const evilHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: service.port,
          path: "/api/health",
          method: "GET",
          headers: { host: `evil.rebind:${service.port}` },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(evilHostStatus).toBe(403);

    const goodHealth = await fetch(`http://127.0.0.1:${service.port}/api/health`);
    expect(goodHealth.status).toBe(200);

    // 3. Unauthorized slow PUT /api/settings must NOT enter settingsWriteTails or block authorized PUT
    const unauthReq = httpRequest({
      host: "127.0.0.1",
      port: service.port,
      path: "/api/settings",
      method: "PUT",
      headers: { "content-type": "application/json" },
    });
    const unauthStatusPromise = new Promise<number>((resolve) => {
      unauthReq.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      unauthReq.on("error", () => resolve(401));
    });
    unauthReq.write('{"themeMode":'); // intentionally never calls .end()

    const authPut = await fetch(`http://127.0.0.1:${service.port}/api/settings`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${service.getToken()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ themeMode: "dark" }),
    });
    expect(authPut.status).toBe(200);
    expect(await unauthStatusPromise).toBe(401);
    unauthReq.destroy();

    // 4. readBody timeout rejects stalled stream with BodyReadTimeoutError
    const stalled = Object.assign(new PassThrough(), {
      aborted: false,
      complete: false,
    }) as unknown as IncomingMessage;
    await expect(readBody(stalled, 1024, 35)).rejects.toBeInstanceOf(BodyReadTimeoutError);
  });
});

describe("U-153: AbortSignal propagation across LibTV, update check, and HTTP routes", () => {
  it("propagates AbortSignal in testLibTvConnection and checkForAppUpdates", async () => {
    let sawLibTvSignalAborted = false;
    const ac1 = new AbortController();
    ac1.abort();
    await testLibTvConnection(
      {
        platform: "libtv",
        accountBaseUrl: "http://127.0.0.1:41998",
        canvasBaseUrl: "http://127.0.0.1:41998",
        allowInsecureLocalHttp: true,
        usertoken: "ut-u153-abort",
      },
      { credentials: null, error: null },
      {
        signal: ac1.signal,
        fetchImpl: (async (_url, init) => {
          sawLibTvSignalAborted = Boolean(init?.signal?.aborted);
          throw new DOMException("aborted", "AbortError");
        }) as typeof fetch,
      },
    );
    expect(sawLibTvSignalAborted).toBe(true);

    let sawUpdateSignalAborted = false;
    const ac2 = new AbortController();
    ac2.abort();
    await checkForAppUpdates({
      feedUrl: "https://api.github.com/repos/example/example/releases/latest",
      signal: ac2.signal,
      fetchImpl: (async (_url, init) => {
        sawUpdateSignalAborted = Boolean(init?.signal?.aborted);
        throw new DOMException("aborted", "AbortError");
      }) as typeof fetch,
    });
    expect(sawUpdateSignalAborted).toBe(true);
  });
});

describe("U-154: LibTV credential cache resilience, remote codec loopback validation, loopback HTTPS parity & lease cleanup", () => {
  it("preserves live LibTV credentials and redaction when codec becomes transiently unavailable on unchanged blob", async () => {
    const settingsDir = await makeTempDir("avw-u154-store-");
    const aes = createAesGcmSecretCodec(randomBytes(32));
    let proxyHealthy = true;
    let decryptCalls = 0;
    const flakyRemoteLikeCodec: SecretCodec = {
      kind: "electron-safe-storage",
      label: "test-remote",
      isAvailable: () => proxyHealthy,
      unavailableReason: () => (proxyHealthy ? null : "proxy offline"),
      encrypt: () => {
        throw new Error("仅支持异步加解密");
      },
      decrypt: () => {
        throw new Error("仅支持异步加解密");
      },
      probeAvailability: async () => proxyHealthy,
      encryptAsync: async (plain) => aes.encrypt(plain),
      decryptAsync: async (blob) => {
        decryptCalls += 1;
        if (!proxyHealthy) throw new Error("transient proxy failure");
        return aes.decrypt(blob);
      },
    };

    const runtime = createSettingsRuntime({ directory: settingsDir, secretCodec: flakyRemoteLikeCodec });
    const secretToken = "ut-u154-persist-998877";
    const saved = await runtime.saveLibTvCredentials({ usertoken: secretToken });
    expect(saved.ok).toBe(true);

    // Simulate proxy outage on subsequent load()
    proxyHealthy = false;
    await runtime.load();
    expect(decryptCalls).toBe(0);
    expect(runtime.generationPlatformCredential("libtv").credentials?.usertoken).toBe(secretToken);
    expect(redactSecrets(`leak=${secretToken}`)).not.toContain(secretToken);

    await runtime.clearLibTvCredentials();
  });

  it("enforces strict http://127.0.0.1:<port> in createRemoteSecretCodec, blocks https loopback when flag=false, and releases LibTV leases", async () => {
    expect(() => createRemoteSecretCodec({ baseUrl: "https://evil.example:443", authToken: "a" })).toThrow();
    expect(() => createRemoteSecretCodec({ baseUrl: "http://localhost:41234", authToken: "a" })).toThrow();
    expect(() => createRemoteSecretCodec({ baseUrl: "http://127.0.0.1:41234/extra", authToken: "a" })).toThrow();
    expect(() => createRemoteSecretCodec({ baseUrl: "http://127.0.0.1", authToken: "a" })).toThrow();
    expect(() => createRemoteSecretCodec({ baseUrl: "http://127.0.0.1:41234", authToken: "a" })).not.toThrow();

    expect(validateLibTvEndpointUrl("https://127.0.0.1:8443", { allowInsecureLocalHttp: false }).ok).toBe(false);
    expect(validateLibTvEndpointUrl("https://127.0.0.1:8443", { allowInsecureLocalHttp: true }).ok).toBe(true);

    // testLibTvConnection passes allowInsecureLocalHttp=true through to createProviderFetch
    const stub = await startLocalStubServer((req, res) => {
      if (req.url === LIBTV_READONLY_ACCOUNT_LIST_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { accounts: [{ accountId: 1001, accountName: "Test", isActive: true }] } }));
        return;
      }
      if (req.url === LIBTV_READONLY_PROJECT_LIST_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { projectMetaList: [] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const connRes = await testLibTvConnection(
      {
        platform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        allowInsecureLocalHttp: true,
        usertoken: "ut-u154-local-http-ok",
      },
      { credentials: null, error: null },
    );
    expect(connRes.ok).toBe(true);

    // LibTV platform releases temporary redaction leases after poll completes
    const ephemeralToken = "ut-u154-ephemeral-lease-777";
    const libtv = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        canvasId: "c1",
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({ credentials: { usertoken: ephemeralToken }, error: null }),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ code: 0, data: { progresses: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    await libtv.poll("t-1");
    expect(listRedactedSecrets()).not.toContain(ephemeralToken);
  });
});

describe("U-155: Dreamina CLI stderr cap, envelope.error extraction & O(N) secret redaction", () => {
  it("redacts x-access-key, x-secret-key, JSON credential fields, CLI secret flags in O(N) linear time", () => {
    const sample =
      'x-access-key: ak_raw_111111 x-secret-key: sk_raw_222222 {"creditToken":"ct_json_333333","sessionId":"sid_444444"} --credit-token ct_cli_555555 --device-code=dc_cli_666666';
    const redacted = redactSecrets(sample);
    for (const raw of ["ak_raw_111111", "sk_raw_222222", "ct_json_333333", "sid_444444", "ct_cli_555555", "dc_cli_666666"]) {
      expect(redacted).not.toContain(raw);
    }
    expect(maskSecretToken('"creditToken": "ct_json_333333"')).toContain("***");
    expect(maskSecretToken("--credit-token ct_cli_555555")).toContain("***");

    // 3 MB adversarial ReDoS check (< 250ms)
    const adversarial = `${'"creditToken":"'.repeat(50_000)}${"a".repeat(2_000_000)}`;
    const t0 = Date.now();
    redactSecrets(adversarial);
    expect(Date.now() - t0).toBeLessThan(250);
  });

  it("caps massive stderr and redacts secrets embedded in envelope.error and diagnostics", async () => {
    const dir = await makeTempDir("avw-u155-cli-");
    const stubScript = path.join(dir, "dreamina-huge-stderr.mjs");
    await writeFile(
      stubScript,
      [
        'const payload = JSON.stringify({',
        '  schemaVersion: "2",',
        '  ok: false,',
        '  error: { code: 1, reason: "boom", message: "failed with err_secret_xyz999", token: "err_secret_xyz999" },',
        '  diagnostics: [{ detail: "diag " + "D".repeat(900) + " x-secret-key: sk_diag_123456" }],',
        '});',
        'process.stdout.write(payload + "\\n");',
        'process.stderr.write("STDERR " + "X".repeat(200000) + " --credit-token ct_stderr_888888");',
        'process.exit(1);',
      ].join("\n"),
      "utf8",
    );

    const runner = createDreaminaCliRunner({
      getCliPath: () => stubScript,
      allowNodeStubScripts: true,
    });
    const res = await runner.authAccount();
    expect(res.ok).toBe(false);
    expect(res.errorMessage).toBeDefined();
    expect((res.errorMessage ?? "").length).toBeLessThanOrEqual(800);
    expect(res.errorMessage ?? "").not.toContain("err_secret_xyz999");
    expect(res.diagnostics[0]?.detail.length ?? 0).toBeLessThanOrEqual(500);
    expect(res.diagnostics[0]?.detail ?? "").not.toContain("sk_diag_123456");

    // Also test stderr fallback path (no envelope) with > 200KB stderr
    const rawStderrStub = path.join(dir, "dreamina-raw-stderr.mjs");
    await writeFile(
      rawStderrStub,
      'process.stderr.write("x-access-key: ak_stderr_999999 " + "Z".repeat(200000)); process.exit(1);\n',
      "utf8",
    );
    const runner2 = createDreaminaCliRunner({
      getCliPath: () => rawStderrStub,
      allowNodeStubScripts: true,
    });
    const res2 = await runner2.authAccount();
    expect(res2.ok).toBe(false);
    expect((res2.errorMessage ?? "").length).toBeLessThanOrEqual(800);
    expect(res2.errorMessage ?? "").not.toContain("ak_stderr_999999");
  });
});

describe("U-156: centralized writeJson error redaction & UNC/control-char/symlink guards", () => {
  it("redacts secrets in writeJson failure envelopes without mutating caller objects", () => {
    const secret = "rt-u156-secret-value-9999";
    registerRedactedSecret(secret);
    try {
      let bodyWritten = "";
      const fakeRes = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        statusCode: 200,
        setHeader: () => undefined,
        end: (chunk: string) => {
          bodyWritten = chunk;
        },
      }) as unknown as ServerResponse;

      const originalPayload = {
        ok: false as const,
        error: {
          code: "boom",
          message: `Bearer sk-live-secret12345678 and ${secret}`,
        },
      };
      writeJson(fakeRes, 500, originalPayload);
      expect(bodyWritten).not.toContain(secret);
      expect(bodyWritten).not.toContain("sk-live-secret12345678");
      // Caller object stays untouched
      expect(originalPayload.error.message).toContain(secret);
    } finally {
      unregisterRedactedSecret(secret);
    }
  });

  it("rejects UNC paths, control chars, and symlinks on /api/publish/cover/upload and /api/media/ingest", async () => {
    const projectRoot = await makeFixture("u156-unc");
    const extDir = await makeTempDir("avw-u156-ext-");
    const realImg = path.join(extDir, "real.png");
    await writeFile(realImg, renderCleanCoverPng(32, 32, [50, 100, 150]));
    const linkImg = path.join(extDir, "link.png");
    let symlinkCreated = false;
    try {
      await symlink(realImg, linkImg);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const service = await startDesktopService({
      token: "tok-u156",
      settings: createSettingsRuntime({ directory: null }),
    });
    services.push(service);
    const headers = {
      authorization: `Bearer ${service.getToken()}`,
      "content-type": "application/json",
    };

    const openRes = await fetch(`http://127.0.0.1:${service.port}/api/project/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: projectRoot }),
    });
    expect(openRes.status).toBe(200);

    for (const badPath of [String.raw`\\attacker\share\cover.png`, "//attacker/share/cover.png", "bad\u0000name.png"]) {
      const r1 = await fetch(`http://127.0.0.1:${service.port}/api/publish/cover/upload`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sourceFilePath: badPath }),
      });
      expect(r1.status).toBe(400);

      const r2 = await fetch(`http://127.0.0.1:${service.port}/api/media/ingest`, {
        method: "POST",
        headers,
        body: JSON.stringify({ targets: ["reference"], files: [badPath] }),
      });
      expect(r2.status).toBe(400);
    }

    if (symlinkCreated) {
      const rLink = await fetch(`http://127.0.0.1:${service.port}/api/publish/cover/upload`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sourceFilePath: linkImg }),
      });
      expect(rLink.status).toBe(400);
    }

    // Control char in fileName rejected on cover upload
    const rCtrlName = await fetch(`http://127.0.0.1:${service.port}/api/publish/cover/upload`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        bytesBase64: renderCleanCoverPng(16, 16, [10, 20, 30]).toString("base64"),
        fileName: "cover\u0007.png",
      }),
    });
    expect(rCtrlName.status).toBe(400);

    // Ensure subdirectory for clean teardown
    await mkdir(path.join(extDir, "noop"), { recursive: true });
  });
});
