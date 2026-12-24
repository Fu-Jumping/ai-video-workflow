// V6-R1C 止血专项回归测试（F-P0-06 & F-P0-07）：
// 全程使用纯内存/本地模拟 DreaminaCliRunner 与临时项目夹具，零真实网络请求、零真实付费额度。
// 覆盖：
// 1. 伪造或未经服务端 /quote 签发的 draftNodeId/canvasId 直调 /dispatch 与 submit → 被拒，nodeConfirm/nodeRun === 0；
// 2. 正常 /quote 后篡改 prompt、model、canvasId、draftNodeId、references 或调低 approvedCreditCeiling / 过期 / 换绑画布 → 被拒，nodeConfirm/nodeRun === 0；
// 3. 同一 quoteId / draftNodeId 并发 Promise.all 双击与顺序重放 → 仅第 1 次成功，其余 409 dreamina-quote-already-consumed，nodeConfirm/nodeRun 均仅 1 次，且幂等键确定性稳定；
// 4. approvedCreditCeiling > 0 但 nodeConfirm 返回缺 creditToken（空或缺失）→ 立即抛 dreamina-credit-token-missing，nodeRun === 0；
// 5. 跨重启恢复：ext-* 写入 facts.batches + authorization，重启后全新空内存 Map 的 dreaminaPlatform + TaskManager 通过 validBinding() 断点续传，且 submission-uncertain / interrupted 重查真实调用 operationStatus({ submitId, projectId: canvasId }) 找回产物而不误报 remote-not-found。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseMediaRecord } from "cranefilm/lib/media-records";

import type { DreaminaCliExecutionResult, DreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import {
  createDreaminaGenerationPlatform,
  deriveDreaminaSubmitId,
  formatDreaminaPlatformTaskId,
} from "../src/service/extensions/dreamina-platform.js";
import { createGenerationExtensionRegistry } from "../src/service/extensions/extension-registry.js";
import { unregisterGenerationExtension } from "../src/service/extensions/generation-slot.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { appendTaskRecord } from "../src/service/tasks/jsonl.js";
import { computeDraftIdempotencyKey, createTaskManager, type ExtensionGenerationDispatchInput, type TaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import type { GenerationPlatform } from "../src/service/tasks/platform-types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];
const openedSessions: ProjectSession[] = [];
const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`v6-r1-dreamina-p0-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function startHttpServer(handler: RequestListener): Promise<{ base: string; close(): Promise<void> }> {
  const server = createServer(handler);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  runningServers.push({ server, close });
  return { base: `http://127.0.0.1:${port}`, close };
}

afterAll(async () => {
  unregisterGenerationExtension();
  for (const session of openedSessions.splice(0).reverse()) {
    await session.close().catch(() => undefined);
  }
  for (const item of runningServers.splice(0).reverse()) {
    await item.close();
  }
  for (const fixture of fixtures.splice(0).reverse()) {
    fixture.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface MockRunnerControls {
  quoteCredits: number;
  quoteCeiling: number;
  quoteRequiresConfirmation: boolean;
  confirmBehavior: "ok" | "missing-token" | "whitespace-token";
  runBehavior: "ok" | "exit20";
  statusBehavior: "running" | "succeeded" | "absent";
  statusHandler?: (input: { submitId: string; projectId: string }) => DreaminaCliExecutionResult;
  onRunAccepted?: (input: { projectId: string; nodeId: string; submitId: string }) => void;
}

function okResult<T = Record<string, unknown>>(data: T): DreaminaCliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    exitKind: "ok",
    envelope: { schemaVersion: "2", ok: true, data },
    data,
    diagnostics: [],
  };
}

function createInMemoryDreaminaRunner(initial: Partial<MockRunnerControls> = {}) {
  const controls: MockRunnerControls = {
    quoteCredits: 24,
    quoteCeiling: 30,
    quoteRequiresConfirmation: true,
    confirmBehavior: "ok",
    runBehavior: "ok",
    statusBehavior: "succeeded",
    ...initial,
  };
  let canvasSeq = 1;
  let nodeSeq = 1;
  const pngBytes = buildValidMockPngBuffer(16, 16, [52, 168, 224, 255]);
  const mp4Bytes = buildValidMockMp4Buffer(5);

  const confirmCalls: Array<{ projectId: string; nodeId: string; creditCeiling: number }> = [];
  const runCalls: Array<{ projectId: string; nodeId: string; submitId: string; creditToken?: string }> = [];
  const statusCalls: Array<{ submitId: string; projectId: string }> = [];
  const downloadCalls: Array<{ resourceId: string; projectId: string; outputPath: string }> = [];

  const runner: DreaminaCliRunner = {
    resolveExecutable: () => ({
      ok: true,
      command: "dreamina-mock",
      prefixArgs: [],
      displayPath: "dreamina-mock",
      source: "path",
    }),
    runRaw: async <T = Record<string, unknown>>() => okResult({} as T),
    version: async () => okResult({ version: "1.5.4-mock" }),
    authAccount: async () =>
      okResult({
        account: { accountId: "acc_mock_01", displayName: "即梦离线测试号", membership: "pro", credits: 1000 },
      }),
    authLogin: async () => okResult({ status: "reused" }),
    authWait: async () => okResult({ status: "logged_in", account: { displayName: "即梦离线测试号" } }),
    canvasCurrent: async () => okResult({}),
    canvasList: async () => okResult({ items: [] }),
    canvasCreate: async ({ title }) => {
      const id = `11111111-2222-4333-8444-${String(canvasSeq++).padStart(12, "0")}`;
      return okResult({
        project: {
          projectId: id,
          title,
          webUrl: `https://jimeng.jianying.com/ai-tool/canvas/${id}`,
        },
      });
    },
    modelList: async ({ type }) =>
      okResult({
        items:
          type === "video"
            ? [{ canonicalModel: "seedance_2.5", displayName: "Seedance 2.5", modes: ["t2v", "first_last_frame", "m2v"] }]
            : [{ canonicalModel: "seedream_5.5", displayName: "Seedream 5.5", modes: ["t2i", "i2i"] }],
      }),
    resourceUpload: async () => okResult({ resourceId: "res-upload-001", mediaType: "image" }),
    nodeCreateImport: async () => okResult({ node: { nodeId: `node_ref_${nodeSeq++}` } }),
    nodeCreateDraft: async ({ mediaType }) => okResult({ node: { nodeId: `node_${mediaType}_${nodeSeq++}` } }),
    nodeQuote: async ({ nodeId }) =>
      okResult({
        nodeId,
        estimatedCredits: controls.quoteCredits,
        minimumCreditCeiling: controls.quoteCeiling,
        creditUnit: "积分",
        requiresConfirmation: controls.quoteRequiresConfirmation,
      }),
    nodeConfirm: async ({ projectId, nodeId, creditCeiling }) => {
      confirmCalls.push({ projectId, nodeId, creditCeiling });
      if (controls.confirmBehavior === "missing-token") {
        return okResult({});
      }
      if (controls.confirmBehavior === "whitespace-token") {
        return okResult({ creditToken: "   " });
      }
      return okResult({ creditToken: "ctok_in_memory_secret_do_not_leak" });
    },
    nodeRun: async ({ projectId, nodeId, submitId, creditToken }) => {
      runCalls.push({ projectId, nodeId, submitId, ...(creditToken ? { creditToken } : {}) });
      if (controls.runBehavior === "exit20") {
        return {
          ok: false,
          exitCode: 20,
          exitKind: "incomplete",
          envelope: { schemaVersion: "2", ok: false, error: { code: 40012, message: "Submission uncertain." } },
          data: null,
          errorCode: 40012,
          errorMessage: "Submission uncertain.",
          diagnostics: [],
        };
      }
      controls.onRunAccepted?.({ projectId, nodeId, submitId });
      return okResult({
        submission: { submitId, nodeId },
        items: [{ nodeId, submitId, state: "accepted" }],
      });
    },
    operationStatus: async ({ submitId, projectId }) => {
      statusCalls.push({ submitId, projectId });
      if (controls.statusHandler) {
        return controls.statusHandler({ submitId, projectId });
      }
      if (controls.statusBehavior === "running") {
        return okResult({ state: "running", resources: [] });
      }
      if (controls.statusBehavior === "absent") {
        return okResult({ state: "absent", resources: [] });
      }
      return okResult({
        state: "succeeded",
        creditsAmount: controls.quoteCredits,
        resources: [{ resourceId: "33333333-4444-4555-8666-000000000001", state: "succeeded" }],
      });
    },
    resourceDownload: async ({ resourceId, projectId, outputPath }) => {
      downloadCalls.push({ resourceId, projectId, outputPath });
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(path.dirname(outputPath), { recursive: true });
      const artifactBytes = outputPath.toLowerCase().endsWith(".mp4") ? mp4Bytes : pngBytes;
      await writeFile(outputPath, artifactBytes);
      return okResult({ outputPath, sizeBytes: artifactBytes.length });
    },
  };

  return { runner, controls, confirmCalls, runCalls, statusCalls, downloadCalls };
}

async function setupHttpDreaminaEnv(
  mock: ReturnType<typeof createInMemoryDreaminaRunner>,
  options: { now?: () => number; quoteTtlMs?: number } = {},
) {
  const settingsDir = await makeTempDir("avw-v6r1-dreamina-settings-");
  const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
  const dreaminaPlatform = createDreaminaGenerationPlatform({
    runner: mock.runner,
    ...(options.now ? { now: options.now } : {}),
    ...(options.quoteTtlMs ? { quoteTtlMs: options.quoteTtlMs } : {}),
  });
  const session = createProjectSession({
    settings,
    dreaminaPlatform,
    generationPollIntervalMs: 10,
  });
  openedSessions.push(session);

  const token = "token-v6-r1-dreamina-p0";
  const config: AccessConfig = { token, allowedOrigins: [] };
  const handler = createRequestHandler(config, session);
  const { base } = await startHttpServer((req, res) => handler(req, res));

  async function request<T = Record<string, unknown>>(method: "GET" | "POST" | "PUT", routePath: string, body?: unknown) {
    const response = await fetch(`${base}${routePath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const rawText = await response.text();
    return {
      status: response.status,
      json: JSON.parse(rawText) as { ok: boolean; data?: T; error?: { code: string; message: string } },
      rawText,
    };
  }

  return { session, dreaminaPlatform, request };
}

describe("F-P0-06 · 即梦服务端报价单绑定、单次消费防重放与 creditToken 强阻断", () => {
  it("1. 伪造或未经 /quote 签发的 draftNodeId / canvasId 直接调 /dispatch 或 platform.submit 均被拒绝且 0 confirm / 0 run", async () => {
    const projectRoot = await makeProjectFixture("forged-draft");
    const mock = createInMemoryDreaminaRunner();
    const env = await setupHttpDreaminaEnv(mock);

    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    // 1a. 未调用 /quote，直接伪造 draftNodeId + canvasId + approvedCreditCeiling 调 /dispatch
    const noQuoteIdRes = await env.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "伪造草稿节点绕过报价",
      modelKey: "seedream_5.5",
      authorized: true,
      authorizedBy: "attacker",
      approvedCreditCeiling: 999,
      draftNodeId: "forged_node_001",
      canvasId: "11111111-2222-4333-8444-999999999999",
    });
    expect(noQuoteIdRes.status).toBe(400);
    expect(noQuoteIdRes.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    // 1b. 伪造任意不存在的 quoteId
    const forgedQuoteIdRes = await env.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "伪造 quoteId 绕过报价",
      modelKey: "seedream_5.5",
      authorized: true,
      authorizedBy: "attacker",
      approvedCreditCeiling: 999,
      quoteId: "dq_forged_not_issued_by_server",
      draftNodeId: "forged_node_001",
      canvasId: "11111111-2222-4333-8444-999999999999",
    });
    expect(forgedQuoteIdRes.status).toBe(400);
    expect(forgedQuoteIdRes.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    // 1c. 直接调用 dreaminaPlatform.submit 传伪造 draftNodeId（无服务端 quoteId）也必须被平台层兜底拒绝
    await expect(
      env.dreaminaPlatform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "直调 submit 伪造 draftNodeId",
        extraParams: {
          approvedCreditCeiling: 999,
          draftNodeId: "forged_node_direct",
          canvasId: "11111111-2222-4333-8444-999999999999",
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-quote-invalid", httpStatus: 400 });

    expect(mock.confirmCalls).toHaveLength(0);
    expect(mock.runCalls).toHaveLength(0);
  });

  it("2. 正常 /quote 后篡改 prompt、model、canvasId、draftNodeId、approvedCreditCeiling、画布换绑或过期均被拒绝且 0 confirm / 0 run", async () => {
    const projectRoot = await makeProjectFixture("tamper-quote");
    const mock = createInMemoryDreaminaRunner({ quoteCredits: 24, quoteCeiling: 30 });
    let clockMs = Date.UTC(2026, 11, 17, 10, 0, 0);
    const env = await setupHttpDreaminaEnv(mock, { now: () => clockMs, quoteTtlMs: 60_000 });

    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    const baseQuotePayload = {
      modality: "image" as const,
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜古街，青石板反光，剑客执灯驻足",
      modelKey: "seedream_5.5",
      aspect: "16:9",
      resolution: "2K",
    };

    const quoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
      estimatedCredits: number;
    }>("POST", "/api/extensions/generation/quote", baseQuotePayload);
    expect(quoteRes.status).toBe(200);
    const quote = quoteRes.json.data!;
    expect(quote.quoteId).toBeTruthy();

    const validDispatchBase = {
      ...baseQuotePayload,
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: quote.minimumCreditCeiling,
      quoteId: quote.quoteId,
      draftNodeId: quote.draftNodeId,
      canvasId: quote.canvasId,
    };

    // 2a. 篡改 prompt
    const badPrompt = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...validDispatchBase,
      prompt: "已被篡改的高风险提示词",
    });
    expect(badPrompt.status).toBe(400);
    expect(badPrompt.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    // 2b. 篡改 modelKey
    const badModel = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...validDispatchBase,
      modelKey: "seedream_5.0_lite",
    });
    expect(badModel.status).toBe(400);
    expect(badModel.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    // 2c. 篡改 canvasId
    const badCanvas = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...validDispatchBase,
      canvasId: "99999999-2222-4333-8444-000000000099",
    });
    expect(badCanvas.status).toBe(400);
    expect(badCanvas.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    // 2d. 篡改 draftNodeId
    const badDraft = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...validDispatchBase,
      draftNodeId: "node_image_tampered_999",
    });
    expect(badDraft.status).toBe(400);
    expect(badDraft.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    // 2e. 调低 approvedCreditCeiling 低于最低要求（10 < 30）
    const lowCeiling = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...validDispatchBase,
      approvedCreditCeiling: 10,
    });
    expect(lowCeiling.status).toBe(402);
    expect(lowCeiling.json).toMatchObject({ ok: false, error: { code: "dreamina-credit-ceiling-exceeded" } });

    // 2f. 负数 approvedCreditCeiling
    const negCeiling = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...validDispatchBase,
      approvedCreditCeiling: -5,
    });
    expect(negCeiling.status).toBe(400);
    expect(negCeiling.json.ok).toBe(false);

    // 2g. 超过 TTL 过期后派发被拒
    const expireQuoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
    }>("POST", "/api/extensions/generation/quote", baseQuotePayload);
    const expiringQuote = expireQuoteRes.json.data!;
    clockMs += 120_000;
    const expiredDispatch = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...baseQuotePayload,
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: expiringQuote.minimumCreditCeiling,
      quoteId: expiringQuote.quoteId,
      draftNodeId: expiringQuote.draftNodeId,
      canvasId: expiringQuote.canvasId,
    });
    expect(expiredDispatch.status).toBe(409);
    expect(expiredDispatch.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-expired" } });

    // 2h. 报价后切换项目绑定画布，原画布报价单派发被拒
    const rebindQuoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
    }>("POST", "/api/extensions/generation/quote", baseQuotePayload);
    const rebindQuote = rebindQuoteRes.json.data!;
    await env.request("POST", "/api/extensions/generation/dreamina/canvas/bind", {
      action: "bind",
      projectId: "aaaaaaaa-bbbb-4ccc-8ddd-000000000077",
      title: "切换后的新画布",
    });
    const staleCanvasDispatch = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...baseQuotePayload,
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: rebindQuote.minimumCreditCeiling,
      quoteId: rebindQuote.quoteId,
      draftNodeId: rebindQuote.draftNodeId,
      canvasId: rebindQuote.canvasId,
    });
    expect(staleCanvasDispatch.status).toBe(409);
    expect(staleCanvasDispatch.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });

    expect(mock.confirmCalls).toHaveLength(0);
    expect(mock.runCalls).toHaveLength(0);
  });

  it("3. 同一 quoteId / draftNodeId 并发 Promise.all 双击与重放：仅第 1 次成功、第 2 次 409、全程 nodeConfirm/nodeRun 仅 1 次且幂等键稳定", async () => {
    const projectRoot = await makeProjectFixture("replay-atomic");
    const mock = createInMemoryDreaminaRunner({ quoteCredits: 24, quoteCeiling: 30 });
    const env = await setupHttpDreaminaEnv(mock);

    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    const quoteBody = {
      modality: "image" as const,
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "并发防重放验证关键帧",
      modelKey: "seedream_5.5",
      aspect: "16:9",
      resolution: "2K",
    };

    const quoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
      estimatedCredits: number;
    }>("POST", "/api/extensions/generation/quote", quoteBody);
    expect(quoteRes.status).toBe(200);
    const quote = quoteRes.json.data!;

    const dispatchPayload = {
      ...quoteBody,
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: quote.minimumCreditCeiling,
      quoteId: quote.quoteId,
      draftNodeId: quote.draftNodeId,
      canvasId: quote.canvasId,
      estimatedCredits: quote.estimatedCredits,
    };

    // 并发双击两条完全一致的 /dispatch 请求
    const [r1, r2] = await Promise.all([
      env.request<{ accepted: boolean; taskId?: string }>("POST", "/api/extensions/generation/dispatch", dispatchPayload),
      env.request<{ accepted: boolean; taskId?: string }>("POST", "/api/extensions/generation/dispatch", dispatchPayload),
    ]);

    const succeeded = [r1, r2].filter((r) => r.status === 200 && r.json.ok && r.json.data?.accepted === true);
    const conflicted = [r1, r2].filter((r) => r.status === 409 && r.json.ok === false);
    expect(succeeded).toHaveLength(1);
    expect(conflicted).toHaveLength(1);
    expect(conflicted[0]!.json.error?.code).toBe("dreamina-quote-already-consumed");

    // 顺序重放第 3 次同样被 409 拒绝
    const r3 = await env.request("POST", "/api/extensions/generation/dispatch", dispatchPayload);
    expect(r3.status).toBe(409);
    expect(r3.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-already-consumed" } });

    await env.session.tasks!.whenSettled();

    // 全程 nodeConfirm 与 nodeRun 严格仅调用 1 次
    expect(mock.confirmCalls).toHaveLength(1);
    expect(mock.runCalls).toHaveLength(1);

    // 验证任务 idempotencyKey 稳定派生自 (providerId, canvasId, draftNodeId)
    const taskId = succeeded[0]!.json.data!.taskId!;
    const task = env.session.tasks!.getTask(taskId)!;
    const expectedIdemKey = computeDraftIdempotencyKey("dreamina", quote.canvasId, quote.draftNodeId);
    expect(task.idempotencyKey).toBe(expectedIdemKey);
    expect(mock.runCalls[0]!.submitId).toBe(deriveDreaminaSubmitId(expectedIdemKey));
  });

  it("4. approvedCreditCeiling > 0 且 nodeConfirm 返回 ok 但缺少/空白 creditToken → 立即抛 dreamina-credit-token-missing 且 nodeRun === 0", async () => {
    const projectRoot = await makeProjectFixture("missing-credit-token");
    const mock = createInMemoryDreaminaRunner({ confirmBehavior: "missing-token" });
    const platform = createDreaminaGenerationPlatform({ runner: mock.runner });

    // 4a. 缺失 creditToken
    const quote1 = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "测试缺失 creditToken 必须阻断 nodeRun",
    });
    expect(quote1.ok).toBe(true);

    await expect(
      platform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "测试缺失 creditToken 必须阻断 nodeRun",
        extraParams: {
          approvedCreditCeiling: quote1.minimumCreditCeiling,
          quoteId: quote1.quoteId,
          draftNodeId: quote1.draftNodeId,
          canvasId: quote1.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-token-missing" });

    // 4b. 空白字符串 creditToken 同样阻断
    mock.controls.confirmBehavior = "whitespace-token";
    const quote2 = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-02",
      prompt: "测试空白 creditToken 必须阻断 nodeRun",
    });
    expect(quote2.ok).toBe(true);

    await expect(
      platform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-02",
        prompt: "测试空白 creditToken 必须阻断 nodeRun",
        extraParams: {
          approvedCreditCeiling: quote2.minimumCreditCeiling,
          quoteId: quote2.quoteId,
          draftNodeId: quote2.draftNodeId,
          canvasId: quote2.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-token-missing" });

    expect(mock.confirmCalls).toHaveLength(2);
    expect(mock.runCalls).toHaveLength(0);
  });

  it("4B. 合法 count > 1（count=2）走 /quote → /dispatch 后台 submit 真实成功，且 /quote(count=2) → /dispatch(count=3) 仍被拦截（0 confirm / 0 run）", async () => {
    const projectRoot = await makeProjectFixture("count-gt-1");
    const mock = createInMemoryDreaminaRunner({ quoteCredits: 48, quoteCeiling: 60 });
    const env = await setupHttpDreaminaEnv(mock);

    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    const quoteBody = {
      modality: "image" as const,
      category: "keyframe" as const,
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "多图批量 count=2 合法链路验证",
      modelKey: "seedream_5.5",
      aspect: "16:9",
      resolution: "2K",
      count: 2,
    };

    const quoteOkRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
      estimatedCredits: number;
    }>("POST", "/api/extensions/generation/quote", quoteBody);
    expect(quoteOkRes.status).toBe(200);
    const quoteOk = quoteOkRes.json.data!;

    // 先验证篡改 count=3 必被拦截（0 confirm / 0 run）
    const tamperedCountRes = await env.request("POST", "/api/extensions/generation/dispatch", {
      ...quoteBody,
      count: 3,
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: quoteOk.minimumCreditCeiling,
      quoteId: quoteOk.quoteId,
      draftNodeId: quoteOk.draftNodeId,
      canvasId: quoteOk.canvasId,
    });
    expect(tamperedCountRes.status).toBe(400);
    expect(tamperedCountRes.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });
    expect(mock.confirmCalls).toHaveLength(0);
    expect(mock.runCalls).toHaveLength(0);

    // 合法原样 count=2 派发：HTTP 200 且后台 submit 校验通过并真实执行 nodeConfirm + nodeRun 成功归档
    const dispatchOkRes = await env.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        ...quoteBody,
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: quoteOk.minimumCreditCeiling,
        quoteId: quoteOk.quoteId,
        draftNodeId: quoteOk.draftNodeId,
        canvasId: quoteOk.canvasId,
        estimatedCredits: quoteOk.estimatedCredits,
      },
    );
    expect(dispatchOkRes.status).toBe(200);
    expect(dispatchOkRes.json.ok).toBe(true);
    expect(dispatchOkRes.json.data?.accepted).toBe(true);

    await env.session.tasks!.whenSettled();
    const task = env.session.tasks!.getTask(dispatchOkRes.json.data!.taskId!)!;
    expect(task.state).toBe("finished");
    expect(task.lifecycleState).toBe("succeeded");
    expect(task.result?.ok).toBe(true);
    expect(mock.confirmCalls).toHaveLength(1);
    expect(mock.runCalls).toHaveLength(1);
  });

  it("4C. 收紧校验：requiresConfirmation=true 且 0 积分时 ceiling=0 同步 402 阻断；报价后篡改参考图磁盘字节同步 400 阻断；LibTV 缺省 modelKey 回填报价模型", async () => {
    const projectRoot = await makeProjectFixture("tighten-checks");
    const mock = createInMemoryDreaminaRunner({
      quoteCredits: 0,
      quoteCeiling: 0,
      quoteRequiresConfirmation: true,
    });
    const env = await setupHttpDreaminaEnv(mock);

    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    // (1) requiresConfirmation=true && estimatedCredits=0 && approvedCreditCeiling=0 → /dispatch 同步 402 阻断
    const zeroConfirmQuoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      requiresConfirmation: boolean;
    }>("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "0 积分但服务端要求确认的场景",
    });
    expect(zeroConfirmQuoteRes.status).toBe(200);
    const zeroConfirmQuote = zeroConfirmQuoteRes.json.data!;
    expect(zeroConfirmQuote.requiresConfirmation).toBe(true);

    const zeroConfirmDispatch = await env.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "0 积分但服务端要求确认的场景",
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: 0,
      quoteId: zeroConfirmQuote.quoteId,
      draftNodeId: zeroConfirmQuote.draftNodeId,
      canvasId: zeroConfirmQuote.canvasId,
    });
    expect(zeroConfirmDispatch.status).toBe(402);
    expect(zeroConfirmDispatch.json).toMatchObject({
      ok: false,
      error: { code: "dreamina-credit-approval-required" },
    });

    // (2) 参考图磁盘字节在 /quote 后被篡改（客户端不传 sha256）→ /dispatch 同步 400 拦截，不先返 200
    mock.controls.quoteCredits = 20;
    mock.controls.quoteCeiling = 25;
    const refDir = path.join(projectRoot, "参考图");
    await mkdir(refDir, { recursive: true });
    const refFilePath = path.join(refDir, "char-ref.png");
    await writeFile(refFilePath, buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]));

    const refQuoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
    }>("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-02",
      prompt: "带参考图 {{Image 1}} 的镜头",
      references: [{ path: "参考图/char-ref.png" }],
    });
    expect(refQuoteRes.status).toBe(200);
    const refQuote = refQuoteRes.json.data!;

    // 报价后在磁盘上篡改参考图字节
    await writeFile(refFilePath, buildValidMockPngBuffer(8, 8, [250, 120, 10, 255]));

    const refTamperedDispatch = await env.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-02",
      prompt: "带参考图 {{Image 1}} 的镜头",
      references: [{ path: "参考图/char-ref.png" }],
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: refQuote.minimumCreditCeiling,
      quoteId: refQuote.quoteId,
      draftNodeId: refQuote.draftNodeId,
      canvasId: refQuote.canvasId,
    });
    expect(refTamperedDispatch.status).toBe(400);
    expect(refTamperedDispatch.json).toMatchObject({ ok: false, error: { code: "dreamina-quote-invalid" } });
    expect(mock.confirmCalls).toHaveLength(0);
    expect(mock.runCalls).toHaveLength(0);

    // (3) LibTV：/quote 指定 modelKey 而 /dispatch 省略时，透传回填报价记录的 resolvedModel
    const libtvSettingsDir = await makeTempDir("avw-v6r1-libtv-model-fallback-");
    const libtvSettings = createSettingsRuntime({ directory: libtvSettingsDir, env: {} });
    await libtvSettings.save({
      generationExtension: { enabled: true, provider: "libtv" },
    });
    const capturedInputs: ExtensionGenerationDispatchInput[] = [];
    const fakeTasks = {
      dispatchExtensionTask: async (input: ExtensionGenerationDispatchInput) => {
        capturedInputs.push(input);
        return {
          ok: true as const,
          data: {
            id: "task-libtv-model-fallback",
            type: "generation" as const,
            state: "queued" as const,
            lifecycleState: "queued" as const,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            stages: [],
            generation: { batchId: "ext-libtv-01" },
          },
        };
      },
    } as unknown as TaskManager;
    const stubLibTvPlatform: GenerationPlatform = {
      platformId: "libtv",
      submit: async () => ({ platformTaskId: "lt-1", platform: "libtv", status: "queued", submittedAt: new Date().toISOString() }),
      poll: async () => ({ platformTaskId: "lt-1", platform: "libtv", status: "completed", submittedAt: new Date().toISOString() }),
      download: async () => ({
        fileNameStem: "out",
        extension: ".mp4",
        content: Buffer.from("ok"),
        contentType: "video/mp4",
      }),
      listJobs: () => [],
      metrics: () => ({ submitCalls: 0, lookupCalls: 0, pollCalls: 0, downloadCalls: 0, duplicateIdempotencyCount: 0 }),
    };
    const registry = createGenerationExtensionRegistry({
      settings: libtvSettings,
      libtvPlatform: stubLibTvPlatform,
      getProjectContext: () => ({ projectRoot, tasks: fakeTasks }),
    });
    const libtvEstimate = (await registry.provider.estimateBeforeAuthorize({
      projectRoot,
      modality: "video",
      category: "video",
      targetId: "镜头-001",
      purpose: "视频",
      prompt: "LibTV 模型回填验证",
      modelKey: "MiniMax-Hailuo-H3",
      duration: "5s",
    })) as { quoteId?: string; minimumCreditCeiling?: number; estimatedCredits: number };
    expect(libtvEstimate.quoteId).toBeTruthy();

    const libtvReceipt = await registry.provider.dispatchGeneration({
      projectRoot,
      modality: "video",
      category: "video",
      targetId: "镜头-001",
      purpose: "视频",
      prompt: "LibTV 模型回填验证",
      duration: "5s",
      authorized: true,
      authorizedBy: "导演",
      approvedCreditCeiling: Math.max(1, libtvEstimate.minimumCreditCeiling ?? libtvEstimate.estimatedCredits),
      params: { quoteId: libtvEstimate.quoteId },
    });
    expect(libtvReceipt.accepted).toBe(true);
    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0]!.model).toBe("MiniMax-Hailuo-H3");
  });

  it("4D. 回归：视频镜头切换 modeType='t2v' 且携带非空 references 时，/quote → /dispatch 正常通过并执行 nodeConfirm + nodeRun（不误报 400 死循环）", async () => {
    const projectRoot = await makeProjectFixture("video-t2v-with-refs");
    // Step 5 视频门禁要求分镜具备完整时长：为夹具分镜补齐时长以配合视频门禁校验
    const storyboardPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbRaw = await readFile(storyboardPath, "utf8");
    await writeFile(storyboardPath, sbRaw.replace("## 一、本段画面与动作\n", "## 一、本段画面与动作\n\n- 时长：5秒\n"), "utf8");
    const mock = createInMemoryDreaminaRunner({ quoteCredits: 32, quoteCeiling: 40 });
    const env = await setupHttpDreaminaEnv(mock);

    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    const refDir = path.join(projectRoot, "参考图");
    await mkdir(refDir, { recursive: true });
    await writeFile(path.join(refDir, "shot-kf.png"), buildValidMockPngBuffer(8, 8, [64, 128, 192, 255]));

    const t2vQuoteBody = {
      modality: "video" as const,
      category: "video" as const,
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "文生视频模式切换回归测试",
      modeType: "t2v",
      modelKey: "seedance_2.5",
      aspect: "16:9",
      duration: "5s",
      references: [{ path: "参考图/shot-kf.png" }],
    };

    const quoteRes = await env.request<{
      quoteId: string;
      draftNodeId: string;
      canvasId: string;
      minimumCreditCeiling: number;
      estimatedCredits: number;
      mode: string;
    }>("POST", "/api/extensions/generation/quote", t2vQuoteBody);
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.json.ok).toBe(true);
    const quote = quoteRes.json.data!;
    expect(quote.mode).toBe("t2v");

    const dispatchRes = await env.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        ...t2vQuoteBody,
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: quote.minimumCreditCeiling,
        quoteId: quote.quoteId,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
        estimatedCredits: quote.estimatedCredits,
        skipKeyframeGate: true,
      },
    );
    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.json.ok).toBe(true);
    expect(dispatchRes.json.data?.accepted).toBe(true);

    await env.session.tasks!.whenSettled();
    const task = env.session.tasks!.getTask(dispatchRes.json.data!.taskId!)!;
    expect(task.state).toBe("finished");
    expect(task.lifecycleState).toBe("succeeded");
    expect(mock.confirmCalls).toHaveLength(1);
    expect(mock.runCalls).toHaveLength(1);
  });
});

describe("F-P0-07 · 扩展任务持久化 facts.batches 跨重启恢复与真实远端 lookupByIdempotencyKey 回查", () => {
  it("5A. 即梦 ext-* 任务落盘 facts.batches 与 authorization，模拟进程重启（空内存 Map 新平台 + 新 TaskManager）通过 validBinding() 自动断点续传归档且零二次提交", async () => {
    const projectRoot = await makeProjectFixture("restart-resume");
    const mock = createInMemoryDreaminaRunner({ statusBehavior: "running" });

    const platformBefore = createDreaminaGenerationPlatform({ runner: mock.runner });
    const managerBefore = await createTaskManager({
      projectRoot,
      dreaminaPlatform: platformBefore,
      generationPollIntervalMs: 10,
    });

    const quote = await platformBefore.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "跨重启续传验证关键帧",
      aspect: "16:9",
      resolution: "2K",
    });
    expect(quote.ok).toBe(true);

    // 派发后等任务拿到 platformReceipt + checkpoint.mediaVersion，再将当前运行快照追加为运行中以模拟进程意外退出
    const dispatched = await managerBefore.dispatchExtensionTask({
      providerId: "dreamina",
      authorized: true,
      authorizedBy: "导演",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "跨重启续传验证关键帧",
      aspect: "16:9",
      resolution: "2K",
      canvasId: quote.canvasId,
      quoteId: quote.quoteId,
      estimatedCredits: quote.estimatedCredits,
      extraParams: {
        approvedCreditCeiling: quote.minimumCreditCeiling,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
        quoteId: quote.quoteId,
      },
    });
    expect(dispatched.ok).toBe(true);
    if (!dispatched.ok) throw new Error(dispatched.error.message);
    const taskId = dispatched.data.id;

    // 轮询等待任务完成 submit + reserveMediaBatch（checkpoint.mediaVersion 已落盘）
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const curr = managerBefore.getTask(taskId);
      if (curr?.platformReceipt && curr.checkpoint?.mediaVersion !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const midTask = managerBefore.getTask(taskId)!;
    expect(midTask.platformReceipt?.platform).toBe("dreamina");
    expect(midTask.checkpoint?.mediaVersion).toBeGreaterThanOrEqual(1);

    // 确认 facts.batches 已持久化至 .cranefilm/generation-batches.jsonl
    const batchesPath = path.join(projectRoot, ".cranefilm", "generation-batches.jsonl");
    expect(existsSync(batchesPath)).toBe(true);
    const batchesRaw = await readFile(batchesPath, "utf8");
    expect(batchesRaw).toContain(midTask.generation!.batchId);
    expect(batchesRaw).toContain(quote.canvasId);
    expect(batchesRaw).toContain(quote.draftNodeId);

    // 先停掉旧实例的后台轮询（不让旧实例下载），再把 midTask 的 running 检查点作为最后一条记录模拟崩溃断电现场
    await managerBefore.cancelTask(taskId);
    await managerBefore.whenSettled();
    await appendTaskRecord(projectRoot, {
      at: new Date().toISOString(),
      id: midTask.id,
      type: "generation",
      state: "running",
      lifecycleState: "running",
      flags: [],
      authorizedBy: midTask.authorizedBy,
      generation: midTask.generation,
      targetPlatform: "dreamina",
      platformReceipt: midTask.platformReceipt,
      checkpoint: midTask.checkpoint,
      idempotencyKey: midTask.idempotencyKey,
      stages: midTask.stages,
      progressHint: "等待平台生成",
    });

    expect(mock.confirmCalls).toHaveLength(1);
    expect(mock.runCalls).toHaveLength(1);

    // 切换远端状态为 succeeded，并构造全新空内存 Map 的 dreaminaPlatform + 新 TaskManager 模拟软件重启
    mock.controls.statusBehavior = "succeeded";
    const freshPlatform = createDreaminaGenerationPlatform({ runner: mock.runner });
    expect(freshPlatform.listJobs()).toHaveLength(0);
    const submitSpy = vi.spyOn(freshPlatform, "submit");

    const freshManager = await createTaskManager({
      projectRoot,
      dreaminaPlatform: freshPlatform,
      generationPollIntervalMs: 10,
    });
    await freshManager.whenSettled();

    const recovered = freshManager.getTask(taskId)!;
    expect(recovered.recovery).not.toBe("reauthorization-required");
    expect(recovered.state).toBe("finished");
    expect(recovered.lifecycleState).toBe("succeeded");
    expect(recovered.result?.ok).toBe(true);
    expect(recovered.flags).not.toContain("interrupted");

    // 严禁二次扣费提交
    expect(submitSpy).not.toHaveBeenCalled();
    expect(mock.confirmCalls).toHaveLength(1);
    expect(mock.runCalls).toHaveLength(1);

    // 产物已落盘并登记入 素材记录/
    const mediaRaw = await readFile(path.join(projectRoot, "素材记录", "镜头-001_关键帧-01.md"), "utf8");
    const parsed = parseMediaRecord(mediaRaw);
    expect(parsed?.candidates.some((c) => c.taskId === taskId && c.downloadStatus === "downloaded")).toBe(true);
  });

  it("5B. 重启后对 submission-uncertain 与 interrupted 即梦任务重查远端状态：空内存平台真实调用 operationStatus({ submitId, projectId: canvasId }) 找回产物而不误报 remote-not-found", async () => {
    const projectRoot = await makeProjectFixture("restart-recheck");
    const mock = createInMemoryDreaminaRunner({ runBehavior: "exit20", statusBehavior: "succeeded" });

    // 1. 派发一条发单失联（exit 20 → submission-uncertain，无 platformReceipt）的即梦任务
    const platformBefore = createDreaminaGenerationPlatform({ runner: mock.runner });
    const managerBefore = await createTaskManager({
      projectRoot,
      dreaminaPlatform: platformBefore,
      generationPollIntervalMs: 10,
    });

    const quoteUncertain = await platformBefore.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "发单失联后跨重启重查验证",
    });
    expect(quoteUncertain.ok).toBe(true);

    const dispatchedUncertain = await managerBefore.dispatchExtensionTask({
      providerId: "dreamina",
      authorized: true,
      authorizedBy: "导演",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "发单失联后跨重启重查验证",
      canvasId: quoteUncertain.canvasId,
      quoteId: quoteUncertain.quoteId,
      estimatedCredits: quoteUncertain.estimatedCredits,
      extraParams: {
        approvedCreditCeiling: quoteUncertain.minimumCreditCeiling,
        draftNodeId: quoteUncertain.draftNodeId,
        canvasId: quoteUncertain.canvasId,
        quoteId: quoteUncertain.quoteId,
      },
    });
    expect(dispatchedUncertain.ok).toBe(true);
    if (!dispatchedUncertain.ok) throw new Error(dispatchedUncertain.error.message);
    await managerBefore.whenSettled();

    const uncertainTaskId = dispatchedUncertain.data.id;
    const uncertainTaskBefore = managerBefore.getTask(uncertainTaskId)!;
    expect(uncertainTaskBefore.lifecycleState).toBe("submission-uncertain");
    expect(uncertainTaskBefore.platformReceipt).toBeUndefined();
    const expectedUncertainSubmitId = deriveDreaminaSubmitId(uncertainTaskBefore.idempotencyKey!);

    // 2. 再准备一条仅有 platformReceipt（缺 checkpoint.mediaVersion）的任务，模拟重启后落入 accepted-interrupted
    mock.controls.runBehavior = "ok";
    const quoteInterrupted = await platformBefore.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "中断付费任务重查续传验证",
    });
    expect(quoteInterrupted.ok).toBe(true);
    mock.controls.statusBehavior = "running";
    const dispatchedInterrupted = await managerBefore.dispatchExtensionTask({
      providerId: "dreamina",
      authorized: true,
      authorizedBy: "导演",
      category: "keyframe",
      objectId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "中断付费任务重查续传验证",
      canvasId: quoteInterrupted.canvasId,
      quoteId: quoteInterrupted.quoteId,
      estimatedCredits: quoteInterrupted.estimatedCredits,
      extraParams: {
        approvedCreditCeiling: quoteInterrupted.minimumCreditCeiling,
        draftNodeId: quoteInterrupted.draftNodeId,
        canvasId: quoteInterrupted.canvasId,
        quoteId: quoteInterrupted.quoteId,
      },
    });
    expect(dispatchedInterrupted.ok).toBe(true);
    if (!dispatchedInterrupted.ok) throw new Error(dispatchedInterrupted.error.message);
    const interruptedTaskId = dispatchedInterrupted.data.id;

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (managerBefore.getTask(interruptedTaskId)?.platformReceipt) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const midInterrupted = managerBefore.getTask(interruptedTaskId)!;
    await managerBefore.cancelTask(interruptedTaskId);
    await managerBefore.whenSettled();

    // 写入缺少 checkpoint.mediaVersion 的 running 记录以模拟崩溃（重启后进入 accepted-interrupted）
    await appendTaskRecord(projectRoot, {
      at: new Date().toISOString(),
      id: midInterrupted.id,
      type: "generation",
      state: "running",
      lifecycleState: "running",
      flags: [],
      authorizedBy: midInterrupted.authorizedBy,
      generation: midInterrupted.generation,
      targetPlatform: "dreamina",
      platformReceipt: midInterrupted.platformReceipt,
      idempotencyKey: midInterrupted.idempotencyKey,
      stages: midInterrupted.stages,
      progressHint: "平台已受理，尚无检查点",
    });
    const expectedInterruptedSubmitId = deriveDreaminaSubmitId(midInterrupted.idempotencyKey!);

    // 模拟软件重启：全新空内存 Map 的 freshPlatform + freshManager
    mock.controls.statusBehavior = "succeeded";
    mock.statusCalls.length = 0;
    const freshPlatform = createDreaminaGenerationPlatform({ runner: mock.runner });
    expect(freshPlatform.listJobs()).toHaveLength(0);

    const freshManager = await createTaskManager({
      projectRoot,
      dreaminaPlatform: freshPlatform,
      generationPollIntervalMs: 10,
    });

    // 验证重启后 interrupted 任务因 validBinding() === true 而被标为 accepted-interrupted，绝非 reauthorization-required
    const interruptedAfterRestart = freshManager.getTask(interruptedTaskId)!;
    expect(interruptedAfterRestart.recovery).toBe("accepted-interrupted");
    expect(interruptedAfterRestart.lifecycleState).toBe("interrupted");
    expect(interruptedAfterRestart.flags).toContain("interrupted");

    // 对 submission-uncertain 任务调用 recheckRemoteTask → 真实触发 operationStatus({ submitId, projectId: canvasId }) 并归档
    const recheckedUncertain = await freshManager.recheckRemoteTask(uncertainTaskId);
    expect(recheckedUncertain.ok).toBe(true);
    if (recheckedUncertain.ok) {
      expect(recheckedUncertain.data.lifecycleState).toBe("succeeded");
      expect(recheckedUncertain.data.result?.ok).toBe(true);
    }
    expect(mock.statusCalls).toContainEqual({
      submitId: expectedUncertainSubmitId,
      projectId: quoteUncertain.canvasId,
    });

    // 对 interrupted 任务调用 recheckRemoteTask → 真实触发 operationStatus({ submitId, projectId: canvasId }) 并归档、清除 interrupted 标记
    const recheckedInterrupted = await freshManager.recheckRemoteTask(interruptedTaskId);
    expect(recheckedInterrupted.ok).toBe(true);
    if (recheckedInterrupted.ok) {
      expect(recheckedInterrupted.data.lifecycleState).toBe("succeeded");
      expect(recheckedInterrupted.data.flags).not.toContain("interrupted");
      expect(recheckedInterrupted.data.result?.ok).toBe(true);
    }
    expect(mock.statusCalls).toContainEqual({
      submitId: expectedInterruptedSubmitId,
      projectId: quoteInterrupted.canvasId,
    });

    // 远端明确返回 absent 时，lookupByIdempotencyKey 才返回 { found: false }
    mock.controls.statusBehavior = "absent";
    const absentLookup = await freshPlatform.lookupByIdempotencyKey("avw-nonexistent-key", undefined, {
      canvasId: quoteUncertain.canvasId,
      projectRoot,
    });
    expect(absentLookup).toEqual({ found: false });

    // 验证通过 platformTaskId 解析的回查也工作正常
    mock.controls.statusBehavior = "succeeded";
    const foundByTaskId = await freshPlatform.lookupByIdempotencyKey("avw-by-task-id", undefined, {
      platformTaskId: formatDreaminaPlatformTaskId(quoteUncertain.canvasId, expectedUncertainSubmitId),
    });
    expect(foundByTaskId.found).toBe(true);
    expect(foundByTaskId.snapshot?.status).toBe("completed");
    expect(foundByTaskId.snapshot?.cdnUrl).toMatch(/^dreamina-resource:\/\//u);
  });

  it("5C. 安全红线：断网 DNS / spawn-error / 超时 / 5xx 含 not found / 缺 canvasId / 远端 failed 均绝不误判为 remote-not-found（防诱发二次付费）", async () => {
    const projectRoot = await makeProjectFixture("recheck-safety-redline");
    const mock = createInMemoryDreaminaRunner({ runBehavior: "exit20", statusBehavior: "running" });

    const platformBefore = createDreaminaGenerationPlatform({ runner: mock.runner });
    const managerBefore = await createTaskManager({
      projectRoot,
      dreaminaPlatform: platformBefore,
      generationPollIntervalMs: 10,
    });

    const quote = await platformBefore.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "反查异常严禁误报 remote-not-found 验证",
    });
    expect(quote.ok).toBe(true);

    const dispatched = await managerBefore.dispatchExtensionTask({
      providerId: "dreamina",
      authorized: true,
      authorizedBy: "导演",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "反查异常严禁误报 remote-not-found 验证",
      canvasId: quote.canvasId,
      quoteId: quote.quoteId,
      estimatedCredits: quote.estimatedCredits,
      extraParams: {
        approvedCreditCeiling: quote.minimumCreditCeiling,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
        quoteId: quote.quoteId,
      },
    });
    expect(dispatched.ok).toBe(true);
    if (!dispatched.ok) throw new Error(dispatched.error.message);
    await managerBefore.whenSettled();
    const taskId = dispatched.data.id;
    expect(managerBefore.getTask(taskId)?.lifecycleState).toBe("submission-uncertain");

    // 模拟软件重启（空内存 Map 的新平台 + 新 TaskManager）
    const freshPlatform = createDreaminaGenerationPlatform({ runner: mock.runner });
    const freshManager = await createTaskManager({
      projectRoot,
      dreaminaPlatform: freshPlatform,
      generationPollIntervalMs: 10,
    });

    const transientFailureCases: Array<{ label: string; result: DreaminaCliExecutionResult }> = [
      {
        label: "HTTP 502 upstream host not found（带 JSON 信封）",
        result: {
          ok: false,
          exitCode: 1,
          exitKind: "error",
          envelope: {
            schemaVersion: "2",
            ok: false,
            error: { code: 502, reason: "not_found", message: "502 Bad Gateway: upstream host not found" },
          },
          data: null,
          errorCode: 502,
          errorReason: "not_found",
          errorMessage: "502 Bad Gateway: upstream host not found",
          diagnostics: [],
        },
      },
      {
        label: "HTTP 503 服务不可用（文本含不存在）",
        result: {
          ok: false,
          exitCode: 1,
          exitKind: "error",
          envelope: {
            schemaVersion: "2",
            ok: false,
            error: { code: 503, message: "upstream service not found / 服务暂不存在" },
          },
          data: null,
          errorCode: 503,
          errorMessage: "upstream service not found / 服务暂不存在",
          diagnostics: [],
        },
      },
      {
        label: "CLI 执行超时 timedOut=true",
        result: {
          ok: false,
          exitCode: null,
          exitKind: "incomplete",
          envelope: null,
          data: null,
          errorCode: "dreamina-timeout",
          errorMessage: "即梦 CLI 执行超时",
          diagnostics: [],
          timedOut: true,
        },
      },
      {
        label: "Node 断网 DNS getaddrinfo ENOTFOUND（无 JSON 信封）",
        result: {
          ok: false,
          exitCode: 1,
          exitKind: "error",
          envelope: null,
          data: null,
          errorMessage: "Error: getaddrinfo ENOTFOUND api.dreamina.example",
          diagnostics: [],
        },
      },
      {
        label: "Node 断网 DNS getaddrinfo ENOTFOUND（包裹 JSON 错误信封但无 404/absent reason）",
        result: {
          ok: false,
          exitCode: 1,
          exitKind: "error",
          envelope: {
            schemaVersion: "2",
            ok: false,
            error: { code: 1, message: "getaddrinfo ENOTFOUND api.dreamina.example" },
          },
          data: null,
          errorCode: 1,
          errorMessage: "getaddrinfo ENOTFOUND api.dreamina.example",
          diagnostics: [],
        },
      },
      {
        label: "Go 断网 DNS no such host",
        result: {
          ok: false,
          exitCode: 1,
          exitKind: "error",
          envelope: {
            schemaVersion: "2",
            ok: false,
            error: { code: 1, reason: "network_error", message: "dial tcp: lookup api.dreamina.example: no such host" },
          },
          data: null,
          errorCode: 1,
          errorReason: "network_error",
          errorMessage: "dial tcp: lookup api.dreamina.example: no such host",
          diagnostics: [],
        },
      },
      {
        label: "spawn-error（dreamina-cli-not-found 且中文消息含「不存在」）",
        result: {
          ok: false,
          exitCode: null,
          exitKind: "spawn-error",
          envelope: null,
          data: null,
          errorCode: "dreamina-cli-not-found",
          errorMessage: "即梦 CLI 可执行文件不存在，请检查路径配置",
          diagnostics: [],
        },
      },
    ];

    for (const tc of transientFailureCases) {
      mock.controls.statusHandler = () => tc.result;
      const res = await freshManager.recheckRemoteTask(taskId);
      expect(res.ok, tc.label).toBe(false);
      if (!res.ok) {
        expect(res.error.code, tc.label).toBe("recheck-failed");
      }
      const after = freshManager.getTask(taskId)!;
      expect(after.lifecycleState, tc.label).toBe("submission-uncertain");
      expect(after.result?.ok === false ? after.result.error.code : "", tc.label).not.toBe("remote-not-found");
    }

    // 缺失 canvasId：直接抛 dreamina-canvas-missing → recheck-failed，绝不返 { found: false } 或标 remote-not-found
    const noCanvasProject = await makeProjectFixture("recheck-missing-canvas");
    const noCanvasTaskId = "task-missing-canvas-01";
    await appendTaskRecord(noCanvasProject, {
      at: new Date().toISOString(),
      id: noCanvasTaskId,
      type: "generation",
      state: "finished",
      lifecycleState: "submission-uncertain",
      flags: [],
      authorizedBy: "导演",
      targetPlatform: "dreamina",
      idempotencyKey: "avw-missing-canvas-idem-key",
      generation: {
        batchId: "ext-missing-canvas",
        snapshotFingerprint: "fp",
        itemIndex: 0,
        ordinal: 1,
        item: {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "无画布任务",
          count: 1,
          platform: "dreamina",
          model: "seedream_5.5",
          scenario: "success",
          references: [],
        },
        estimatedAmount: 10,
        concurrencyLimit: 1,
        idempotencyKey: "avw-missing-canvas-idem-key",
        attemptNumber: 1,
      },
      stages: [],
      result: {
        ok: false,
        error: { code: "generation-submission-uncertain", message: "提交结果待核查" },
      },
    });
    const statusCallsBeforeMissingCanvas = mock.statusCalls.length;
    const noCanvasManager = await createTaskManager({
      projectRoot: noCanvasProject,
      dreaminaPlatform: createDreaminaGenerationPlatform({ runner: mock.runner }),
      generationPollIntervalMs: 10,
    });
    const missingCanvasRecheck = await noCanvasManager.recheckRemoteTask(noCanvasTaskId);
    expect(missingCanvasRecheck.ok).toBe(false);
    if (!missingCanvasRecheck.ok) {
      expect(missingCanvasRecheck.error.code).toBe("recheck-failed");
      expect(missingCanvasRecheck.error.message).toContain("canvasId");
    }
    expect(noCanvasManager.getTask(noCanvasTaskId)?.lifecycleState).toBe("submission-uncertain");
    expect(mock.statusCalls.length).toBe(statusCallsBeforeMissingCanvas);

    // 远端返回明确业务 state="failed"：标 generation-remote-failed，绝不误标 remote-not-found
    mock.controls.statusHandler = () =>
      okResult({ state: "failed", errorMessage: "远端安全审核未通过", resources: [] });
    const failedRecheck = await freshManager.recheckRemoteTask(taskId);
    expect(failedRecheck.ok).toBe(true);
    if (failedRecheck.ok) {
      expect(failedRecheck.data.lifecycleState).toBe("failed");
      expect(failedRecheck.data.failureClass).toBe("remote-failed");
      expect(failedRecheck.data.result?.ok === false ? failedRecheck.data.result.error.code : "").toBe(
        "generation-remote-failed",
      );
    }

    // 对照正例：远端返回结构化 JSON 信封 404 + operation_not_found → 才确认 { found: false } 并标记 remote-not-found
    mock.controls.statusHandler = () => ({
      ok: false,
      exitCode: 1,
      exitKind: "error",
      envelope: {
        schemaVersion: "2",
        ok: false,
        error: { code: 404, reason: "operation_not_found", message: "Operation not found" },
      },
      data: null,
      errorCode: 404,
      errorReason: "operation_not_found",
      errorMessage: "Operation not found",
      diagnostics: [],
    });
    const absentLookup = await freshPlatform.lookupByIdempotencyKey("avw-confirmed-404-key", undefined, {
      canvasId: quote.canvasId,
      projectRoot,
    });
    expect(absentLookup).toEqual({ found: false });

    const absentRecheck = await freshManager.recheckRemoteTask(taskId);
    expect(absentRecheck.ok).toBe(true);
    if (absentRecheck.ok) {
      expect(absentRecheck.data.result?.ok === false ? absentRecheck.data.result.error.code : "").toBe(
        "remote-not-found",
      );
    }
  });
});
