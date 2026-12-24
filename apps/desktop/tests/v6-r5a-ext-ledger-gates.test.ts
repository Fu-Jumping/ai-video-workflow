// Batch 5 Line 5A 专项回归测试：
// 覆盖 F-P1-22 / F-P1-23 / F-P1-27 / F-P1-28 / F-P1-30 / F-P1-31 / F-P1-32 / F-P1-33 / F-P2-08。
// 全程纯内存/环回桩/临时夹具，零真实网络与零真实付费额度。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
} from "cranefilm/lib/libtv/model-catalog";
import {
  mediaBatchRecordPath,
  parseMediaBatchRecord,
  parseMediaRecord,
  writeMediaRecord,
} from "cranefilm/lib/media-records";

import type { DreaminaCliExecutionResult, DreaminaCliRunner } from "../src/service/extensions/dreamina-cli-runner.js";
import { bindDreaminaCanvas } from "../src/service/extensions/dreamina-bindings.js";
import {
  createDreaminaGenerationPlatform,
  resolveDreaminaMode,
  rewritePromptReferencesForDreamina,
} from "../src/service/extensions/dreamina-platform.js";
import { unregisterGenerationExtension } from "../src/service/extensions/generation-slot.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { generateFreeformDraft, previewFreeformOrder } from "../src/service/references/freeform-gen.js";
import { readReferencesIndex } from "../src/service/references/library.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { ledgerCsv, projectLedger, taskLedgerRow } from "../src/service/tasks/generation-facts.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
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
  const fixture = await createHealthCheckFixture(`v6-r5a-${name}`);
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

function okCli<T = Record<string, unknown>>(data: T): DreaminaCliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    exitKind: "ok",
    envelope: { schemaVersion: "2", ok: true, data },
    data,
    diagnostics: [],
  };
}

function createFakeDreaminaRunner(options: {
  failImportCount?: number;
  multiResourceCount?: number;
  runExit10Reason?: "ceiling_too_low" | "unconfirmed";
  runExit10Ceiling?: number;
  reportedCredits?: number;
} = {}) {
  let resourceSeq = 0;
  let importNodeSeq = 0;
  let draftNodeSeq = 0;
  let remainingImportFailures = options.failImportCount ?? 0;
  const uploadCalls: Array<{ filePath: string; projectId: string }> = [];
  const importCalls: Array<{ resourceId: string; projectId: string }> = [];
  const draftCalls: Array<{ mode: string; refs?: readonly string[]; prompt: string; count?: number }> = [];
  const pngBytes = buildValidMockPngBuffer(16, 16, [28, 144, 210, 255]);
  const mp4Bytes = buildValidMockMp4Buffer(5);

  const runner: DreaminaCliRunner = {
    resolveExecutable: () => ({
      ok: true,
      command: "dreamina-canvas",
      prefixArgs: [],
      displayPath: "dreamina-canvas",
      source: "path",
    }),
    runRaw: async () => okCli({}) as never,
    version: async () => okCli({ version: "2.1.0" }),
    authAccount: async () => okCli({ account: { accountId: "acc_5a", displayName: "即梦测试号", credits: 1000 } }),
    authLogin: async () => okCli({ status: "logged_in" }),
    authWait: async () => okCli({ status: "logged_in" }),
    canvasCurrent: async () =>
      okCli({
        projectId: "cvs_5a_01",
        title: "5A 测试画布",
        webUrl: "https://jimeng.jianying.com/canvas/cvs_5a_01",
      }),
    canvasList: async () =>
      okCli({
        items: [{ projectId: "cvs_5a_01", title: "5A 测试画布", webUrl: "https://jimeng.jianying.com/canvas/cvs_5a_01" }],
      }),
    canvasCreate: async () =>
      okCli({
        projectId: "cvs_5a_01",
        title: "5A 测试画布",
        webUrl: "https://jimeng.jianying.com/canvas/cvs_5a_01",
      }),
    modelList: async ({ type }) =>
      okCli({
        items:
          type === "video"
            ? [{ canonicalModel: "seedance_2.5", displayName: "Seedance 2.5", modes: ["t2v", "first_last_frame", "m2v"], maxRefs: 9, ratios: ["16:9"], resolutions: ["720P"], durations: [5, 10] }]
            : [{ canonicalModel: "seedream_5.5", displayName: "Seedream 5.5", modes: ["t2i", "i2i"], maxRefs: 6, ratios: ["16:9", "1:1"], resolutions: ["2K"], durations: [] }],
      }),
    resourceUpload: async (input) => {
      uploadCalls.push({ filePath: input.filePath, projectId: input.projectId });
      resourceSeq += 1;
      return okCli({ resourceId: `res_up_${resourceSeq}` });
    },
    nodeCreateImport: async (input) => {
      importCalls.push({ resourceId: input.resourceId, projectId: input.projectId });
      if (remainingImportFailures > 0) {
        remainingImportFailures -= 1;
        return {
          ok: false,
          exitCode: 1,
          exitKind: "error",
          envelope: { ok: false, error: { code: 500, message: "transient import failure" } },
          data: null,
          errorCode: 500,
          errorMessage: "transient import failure",
          diagnostics: [],
        };
      }
      importNodeSeq += 1;
      return okCli({ node: { nodeId: `imp_node_${importNodeSeq}` } });
    },
    nodeCreateDraft: async (input) => {
      draftCalls.push({ mode: input.mode, refs: input.refs, prompt: input.prompt, count: input.count });
      draftNodeSeq += 1;
      return okCli({ node: { nodeId: `draft_5a_${draftNodeSeq}` } });
    },
    nodeQuote: async () =>
      okCli({
        estimatedCredits: 24,
        minimumCreditCeiling: 30,
        creditUnit: "积分",
        requiresConfirmation: true,
      }),
    nodeConfirm: async () => okCli({ creditToken: "ctok_5a_test_token" }),
    nodeRun: async (input) => {
      if (options.runExit10Reason) {
        const ceiling = options.runExit10Ceiling ?? 60;
        return {
          ok: false,
          exitCode: 10,
          exitKind: "credit-confirmation-required",
          envelope: {
            ok: false,
            error: { code: 40018, message: "Credit ceiling confirmation required." },
            creditConfirmation: {
              reason: options.runExit10Reason,
              minimumCreditCeiling: ceiling,
              estimatedCredits: ceiling,
              creditUnit: "积分",
            },
          },
          data: null,
          errorCode: 40018,
          errorMessage: "Credit ceiling confirmation required.",
          creditConfirmation: {
            reason: options.runExit10Reason,
            minimumCreditCeiling: ceiling,
            estimatedCredits: ceiling,
            creditUnit: "积分",
          },
          diagnostics: [],
        };
      }
      return okCli({ submitId: input.submitId });
    },
    operationStatus: async () => {
      const count = options.multiResourceCount ?? 1;
      const resources = Array.from({ length: count }, (_, idx) => ({
        resourceId: `res_out_${idx + 1}`,
        state: "succeeded",
      }));
      return okCli({
        state: "succeeded",
        resources,
        ...(options.reportedCredits !== undefined ? { actualCredits: options.reportedCredits } : {}),
      });
    },
    resourceDownload: async (input) => {
      await mkdir(path.dirname(input.outputPath), { recursive: true });
      const payload = input.resourceId.includes("vid") ? mp4Bytes : pngBytes;
      await writeFile(input.outputPath, payload);
      return okCli({ outputPath: input.outputPath });
    },
  };

  return { runner, uploadCalls, importCalls, draftCalls };
}

async function setupHttpEnv(runner?: DreaminaCliRunner) {
  const settingsDir = await makeTempDir("avw-r5a-settings-");
  const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
  const dreaminaPlatform = runner ? createDreaminaGenerationPlatform({ runner }) : undefined;
  const session = createProjectSession({
    settings,
    ...(dreaminaPlatform ? { dreaminaPlatform } : {}),
    generationPollIntervalMs: 5,
  });
  openedSessions.push(session);
  const access: AccessConfig = { token: "test-token-r5a", allowedOrigins: [] };
  const handler = createRequestHandler(access, session);
  const server = await startHttpServer((req, res) => handler(req, res));

  async function request<T = unknown>(
    method: string,
    pathname: string,
    body?: unknown,
  ): Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code: string; message: string; minimumCreditCeiling?: number } } }> {
    const response = await fetch(`${server.base}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${access.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await response.json()) as {
      ok: boolean;
      data?: T;
      error?: { code: string; message: string; minimumCreditCeiling?: number };
    };
    return { status: response.status, json };
  }

  return { session, settings, request };
}

describe("Batch 5 Line 5A · 账本、多候选下载、参考图防重/中文别名、画布隔离与门禁", () => {
  it("F-P1-22: submit() 绝不把报价预估写成 actualCredits；账本仅汇总 settlement==='actual' 的真实已结算行", async () => {
    const projectRoot = await makeProjectFixture("fp1-22-ledger");
    const { runner } = createFakeDreaminaRunner({ reportedCredits: 22 });
    const platform = createDreaminaGenerationPlatform({ runner });

    const quote = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "阿岚",
      purpose: "主图",
      prompt: "测试账本实扣口径",
    });
    expect(quote.ok).toBe(true);
    const snap = await platform.submit({
      projectRoot,
      category: "character",
      objectId: "阿岚",
      purpose: "主图",
      prompt: "测试账本实扣口径",
      estimatedCredits: quote.estimatedCredits,
      extraParams: {
        approvedCreditCeiling: quote.minimumCreditCeiling,
        quoteId: quote.quoteId,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
      },
    });
    // submit() 阶段严禁把 quoted/estimatedCredits 提前写入 actualCredits
    expect(snap.actualCredits).toBeUndefined();

    const polled = await platform.poll(snap.platformTaskId);
    expect(polled.status).toBe("completed");
    expect(polled.actualCredits).toBe(22);

    // 验证 LibTV submit() 同样不把 estimatedCredits 写成 actualCredits
    const libStub = await startHttpServer((req, res) => {
      if (req.url?.includes("/api/task/generation/create")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: "lib_t_1" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { progresses: [] } }));
    });
    const libtv = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: libStub.base,
        canvasBaseUrl: libStub.base,
        canvasId: null,
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({ credentials: { usertoken: "ut-ledger-test" }, error: null }),
    });
    const libSnap = await libtv.submit({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "LibTV submit 账本校验",
      estimatedCredits: 15,
    });
    expect(libSnap.actualCredits).toBeUndefined();

    // 验证账本聚合：unknown/failed/estimated 行即使残留 actualCredits 也绝不计入 realActualCreditsTotal
    const view = projectLedger([
      {
        taskId: "t_actual",
        batchId: "b1",
        snapshotFingerprint: "fp1",
        objectId: "镜头-001",
        category: "keyframe",
        authorizedBy: "导演",
        platform: "dreamina",
        model: "seedream_5.5",
        status: "succeeded",
        costKind: "real",
        estimatedAmount: 24,
        simulatedAmount: 0,
        actualCredits: 22,
        settlement: "actual",
        at: "2026-12-17T01:00:00.000Z",
      },
      {
        taskId: "t_failed_stale_credits",
        batchId: "b1",
        snapshotFingerprint: "fp1",
        objectId: "镜头-001",
        category: "keyframe",
        authorizedBy: "导演",
        platform: "dreamina",
        model: "seedream_5.5",
        status: "failed",
        costKind: "real",
        estimatedAmount: 24,
        simulatedAmount: 0,
        actualCredits: 24,
        settlement: "unknown",
        at: "2026-12-17T02:00:00.000Z",
      },
      {
        taskId: "t_estimated_only",
        batchId: "b1",
        snapshotFingerprint: "fp1",
        objectId: "镜头-001",
        category: "keyframe",
        authorizedBy: "导演",
        platform: "libtv",
        model: DEFAULT_IMAGE_MODEL_KEY,
        status: "succeeded",
        costKind: "estimated",
        estimatedAmount: 10,
        simulatedAmount: 0,
        settlement: "estimated",
        at: "2026-12-17T03:00:00.000Z",
      },
    ]);
    expect(view.summary.realActualCreditsTotal).toBe(22);
    expect(view.summary.actualCreditsTotal).toBe(22);
    expect(ledgerCsv(view)).not.toContain(",24,unknown,");

    // 验证 taskLedgerRow 会剥离非成功态的残留 actualCredits
    const failedRow = taskLedgerRow(
      {
        id: "t_fail_row",
        type: "generation",
        state: "finished",
        lifecycleState: "failed",
        flags: [],
        authorizedBy: "导演",
        actualCredits: 99,
        platformReceipt: { platform: "dreamina", platformTaskId: "cvs:1", submittedAt: "2026-12-17T00:00:00Z", actualCredits: 99 },
        stages: [],
        progressHint: "失败",
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
      {
        batchId: "b1",
        snapshotFingerprint: "fp",
        ordinal: 1,
        itemIndex: 0,
        item: {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "p",
          count: 1,
          platform: "dreamina",
          model: "seedream_5.5",
          scenario: "success",
          references: [],
        },
        estimatedAmount: 24,
        concurrencyLimit: 1,
        idempotencyKey: "k1",
        attemptNumber: 1,
      },
    );
    expect(failedRow.settlement).toBe("unknown");
    expect(failedRow.actualCredits).toBeUndefined();
  });

  it("F-P1-23: Dreamina count=3 完整下载并归档全部 3 张候选图（c01 默认选中、c02/c03 未选中）", async () => {
    const projectRoot = await makeProjectFixture("fp1-23-multi");
    const { runner } = createFakeDreaminaRunner({ multiResourceCount: 3, reportedCredits: 36 });
    const env = await setupHttpEnv(runner);
    await env.request("POST", "/api/project/open", { path: projectRoot });
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    const quoteBody = {
      modality: "image" as const,
      category: "character" as const,
      objectId: "阿岚",
      purpose: "主图",
      prompt: "三张候选图同时生成归档",
      modelKey: "seedream_5.5",
      count: 3,
    };
    const qRes = await env.request<{ quoteId: string; draftNodeId: string; canvasId: string; minimumCreditCeiling: number }>(
      "POST",
      "/api/extensions/generation/quote",
      quoteBody,
    );
    expect(qRes.json.ok).toBe(true);
    const quote = qRes.json.data!;

    const dRes = await env.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        ...quoteBody,
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: quote.minimumCreditCeiling,
        quoteId: quote.quoteId,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
      },
    );
    expect(dRes.json.ok).toBe(true);
    expect(dRes.json.data?.accepted).toBe(true);

    await env.session.tasks!.whenSettled();
    const task = env.session.tasks!.getTask(dRes.json.data!.taskId!)!;
    expect(task.lifecycleState).toBe("succeeded");

    const recordRaw = await readFile(path.join(projectRoot, "素材记录", "阿岚_主图.md"), "utf8");
    const mediaRecord = parseMediaRecord(recordRaw);
    expect(mediaRecord?.candidates).toHaveLength(3);
    expect(mediaRecord?.candidates.filter((c) => c.selected)).toHaveLength(1);
    expect(mediaRecord?.candidates[0]?.selected).toBe(true);
    expect(mediaRecord?.candidates[1]?.selected).toBe(false);
    expect(mediaRecord?.candidates[2]?.selected).toBe(false);
    expect(mediaRecord?.candidates.every((c) => c.reviewStatus === "unreviewed")).toBe(true);

    const batchRaw = await readFile(path.join(projectRoot, mediaBatchRecordPath({ category: "character", objectId: "阿岚", purpose: "主图" }, 1)), "utf8");
    const parsedBatch = parseMediaBatchRecord(batchRaw);
    expect(parsedBatch?.expectedCount).toBe(3);
    expect(parsedBatch?.actualCount).toBe(3);
    expect(parsedBatch?.candidates).toHaveLength(3);
  });

  it("F-P1-27: 同画布并发上传去重锁、导入失败暂存复用 resourceId、中文连写 @别名替换、纯 t2i 不篡改模式", async () => {
    // 1. 中文连写 @别名替换（长名优先，不被负向前瞻误拦截）与 ASCII 前缀保护
    const rewritten = rewritePromptReferencesForDreamina(
      "@阿岚三视图站在雨夜长街，回望@阿岚，以及@cat和@category",
      [
        { index: 1, relativePath: "参考/阿岚.png", nodeId: "node_short", resourceId: "r1", label: "阿岚" },
        { index: 2, relativePath: "参考/阿岚三视图.png", nodeId: "node_long", resourceId: "r2", label: "阿岚三视图" },
        { index: 3, relativePath: "参考/cat.png", nodeId: "node_cat", resourceId: "r3", label: "cat" },
      ],
    );
    expect(rewritten).toBe("{{node:node_long}}站在雨夜长街，回望{{node:node_short}}，以及{{node:node_cat}}和@category");

    // 2. resolveDreaminaMode 显式 t2i 带参考图绝不静默变更为 i2i
    expect(resolveDreaminaMode({ category: "keyframe", modeType: "t2i", refCount: 2 })).toBe("t2i");
    expect(resolveDreaminaMode({ category: "keyframe", modeType: "text2image", refCount: 1 })).toBe("t2i");

    // 3. 并发上传锁 + nodeCreateImport 失败时暂存 resourceId，重试跳过 resourceUpload
    const projectRoot = await makeProjectFixture("fp1-27-dedup");
    await bindDreaminaCanvas(projectRoot, {
      canvasId: "cvs_5a_01",
      title: "5A 测试画布",
      webUrl: "https://jimeng.jianying.com/canvas/cvs_5a_01",
    });
    const refDir = path.join(projectRoot, "参考图");
    await mkdir(refDir, { recursive: true });
    await writeFile(path.join(refDir, "ref.png"), buildValidMockPngBuffer(8, 8, [99, 88, 77, 255]));

    const failFirst = createFakeDreaminaRunner({ failImportCount: 1 });
    const platform = createDreaminaGenerationPlatform({ runner: failFirst.runner });
    // 第 1 次：resourceUpload 成功拿到 res_up_1 后 nodeCreateImport 失败，应落盘暂存
    const failedQuote = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "阿岚",
      purpose: "主图",
      prompt: "参考 @ref 生成",
      references: [{ path: "参考图/ref.png", label: "ref" }],
    });
    expect(failedQuote.ok).toBe(false);
    expect(failFirst.uploadCalls).toHaveLength(1);
    expect(failFirst.importCalls).toHaveLength(1);
    expect(existsSync(path.join(projectRoot, ".cranefilm", "dreamina-staged-uploads.json"))).toBe(true);

    // 第 2 次（同时并发 2 路）：应直接复用暂存 resourceId（resourceUpload 仍为 1 次！），且 nodeCreateImport 也只再调用 1 次！
    const [qA, qB] = await Promise.all([
      platform.quoteGeneration({
        projectRoot,
        category: "character",
        objectId: "阿岚",
        purpose: "主图",
        prompt: "参考 @ref 生成 A",
        references: [{ path: "参考图/ref.png", label: "ref" }],
      }),
      platform.quoteGeneration({
        projectRoot,
        category: "character",
        objectId: "阿岚",
        purpose: "主图",
        prompt: "参考 @ref 生成 B",
        references: [{ path: "参考图/ref.png", label: "ref" }],
      }),
    ]);
    expect(qA.ok).toBe(true);
    expect(qB.ok).toBe(true);
    expect(failFirst.uploadCalls).toHaveLength(1);
    expect(failFirst.importCalls).toHaveLength(2);

    // 4. 显式 t2i + 非空 references 走完整 quoteGeneration 不上传参考图也不附加 refs
    const t2iQuote = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "阿岚",
      purpose: "主图",
      prompt: "纯文生图不附参考",
      modeType: "t2i",
      references: [{ path: "参考图/ref.png", label: "ref" }],
    });
    expect(t2iQuote.ok).toBe(true);
    expect(t2iQuote.mode).toBe("t2i");
    expect(failFirst.draftCalls.at(-1)?.mode).toBe("t2i");
    expect(failFirst.draftCalls.at(-1)?.refs).toEqual([]);
  });

  it("F-P1-28: 非即梦模式（Disabled / LibTV / Mock）绝不泄漏即梦画布绑定字段", async () => {
    const projectRoot = await makeProjectFixture("fp1-28-isolation");
    await bindDreaminaCanvas(projectRoot, {
      canvasId: "cvs_secret_dreamina",
      title: "即梦私有画布",
      webUrl: "https://jimeng.jianying.com/canvas/cvs_secret_dreamina",
    });

    const { runner } = createFakeDreaminaRunner();
    const env = await setupHttpEnv(runner);
    await env.request("POST", "/api/project/open", { path: projectRoot });

    // 1. Disabled
    await env.request("PUT", "/api/settings", { generationExtension: { enabled: false, provider: "dreamina" } });
    const disabledStatus = await env.request<Record<string, unknown>>("GET", "/api/extensions/generation/status");
    expect(disabledStatus.json.data?.canvasId).toBeNull();
    expect(disabledStatus.json.data?.canvasWebUrl).toBeNull();
    expect(disabledStatus.json.data?.canvas).toBeNull();

    // 2. Mock
    await env.request("PUT", "/api/settings", { generationExtension: { enabled: true, provider: "mock" } });
    const mockStatus = await env.request<Record<string, unknown>>("GET", "/api/extensions/generation/status");
    expect(mockStatus.json.data?.providerId).toBe("mock");
    expect(mockStatus.json.data?.canvasId).toBeNull();
    expect(mockStatus.json.data?.canvasWebUrl).toBeNull();
    expect(mockStatus.json.data?.canvas).toBeNull();

    // 3. LibTV
    await env.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "libtv", libtvCanvasId: "lib_proj_77" },
    });
    const libtvStatus = await env.request<Record<string, unknown>>("GET", "/api/extensions/generation/status");
    expect(libtvStatus.json.data?.providerId).toBe("libtv");
    expect(libtvStatus.json.data?.canvasId).toBe("lib_proj_77");
    expect(libtvStatus.json.data?.canvasWebUrl).toBeNull();
    expect(libtvStatus.json.data?.canvas).toBeNull();

    // 4. Dreamina 仅在此刻露出画布
    await env.request("PUT", "/api/settings", { generationExtension: { enabled: true, provider: "dreamina" } });
    const dreaminaStatus = await env.request<Record<string, unknown>>("GET", "/api/extensions/generation/status");
    expect(dreaminaStatus.json.data?.providerId).toBe("dreamina");
    expect(dreaminaStatus.json.data?.canvasId).toBe("cvs_secret_dreamina");
    expect(dreaminaStatus.json.data?.canvasWebUrl).toBe("https://jimeng.jianying.com/canvas/cvs_secret_dreamina");
    expect(dreaminaStatus.json.data?.canvas).not.toBeNull();
  });

  it("F-P1-30: 扩展派发复用 Step4/Step5 门禁与 429 退避；区分 exit 10 与真实 402；绝不从真平台静默回落 Mock", async () => {
    const projectRoot = await makeProjectFixture("fp1-30-gates");
    // 1. 制造一张未审核的关键帧（应触发 Step 4 keyframe-review-required）
    const kfDir = path.join(projectRoot, "04_图片提示词", "_媒体", "镜头-001");
    await mkdir(kfDir, { recursive: true });
    const kfRelPath = "04_图片提示词/_媒体/镜头-001/镜头-001_关键帧-01_v001_c01.png";
    const kfBytes = buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]);
    await writeFile(path.join(projectRoot, kfRelPath), kfBytes);
    await writeMediaRecord(projectRoot, {
      identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" },
      displayName: "镜头-001·关键帧-01",
      source: "generated",
      currentSelection: "镜头-001_关键帧-01_v001_c01.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "镜头-001_关键帧-01_v001_c01.png",
          relativePath: kfRelPath,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          taskId: "t_kf",
          bytes: kfBytes.length,
        },
      ],
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    });

    const { runner } = createFakeDreaminaRunner();
    const dreamina = createDreaminaGenerationPlatform({ runner });
    const manager = await createTaskManager({
      projectRoot,
      dreaminaPlatform: dreamina,
      generationPollIntervalMs: 5,
    });

    // 1a. Step 4 关键帧未审核拦截视频派发
    const blockedStep4 = await manager.dispatchExtensionTask({
      providerId: "dreamina",
      authorized: true,
      authorizedBy: "导演",
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "生视频门禁测试",
      duration: "5",
      extraParams: { approvedCreditCeiling: 30 },
    });
    expect(blockedStep4.ok).toBe(false);
    if (!blockedStep4.ok) expect(blockedStep4.error.code).toBe("keyframe-review-required");

    // 1b. skipKeyframeGate=true 越过 Step 4 后，Step 5 分镜时长缺失继续拦截
    const blockedStep5 = await manager.dispatchExtensionTask({
      providerId: "dreamina",
      authorized: true,
      authorizedBy: "导演",
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "生视频分镜时长门禁测试",
      duration: "5",
      skipKeyframeGate: true,
      extraParams: { approvedCreditCeiling: 30 },
    });
    expect(blockedStep5.ok).toBe(false);
    if (!blockedStep5.ok) expect(blockedStep5.error.code).toBe("generation-batch-invalid");

    // 2. exit 10 积分重确认保留错误码与新上限 minimumCreditCeiling，绝不伪装成 generation-payment-failed
    const exit10Runner = createFakeDreaminaRunner({ runExit10Reason: "ceiling_too_low", runExit10Ceiling: 88 });
    const exit10Env = await setupHttpEnv(exit10Runner.runner);
    await exit10Env.request("POST", "/api/project/open", { path: projectRoot });
    await exit10Env.request("PUT", "/api/settings", { generationExtension: { enabled: true, provider: "dreamina" } });
    const qExit10 = await exit10Env.request<{ quoteId: string; draftNodeId: string; canvasId: string; minimumCreditCeiling: number }>(
      "POST",
      "/api/extensions/generation/quote",
      { modality: "image", category: "character", objectId: "阿岚", purpose: "主图", prompt: "exit 10 校验" },
    );
    const dExit10 = await exit10Env.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        modality: "image",
        category: "character",
        objectId: "阿岚",
        purpose: "主图",
        prompt: "exit 10 校验",
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: qExit10.json.data!.minimumCreditCeiling,
        quoteId: qExit10.json.data!.quoteId,
        draftNodeId: qExit10.json.data!.draftNodeId,
        canvasId: qExit10.json.data!.canvasId,
      },
    );
    await exit10Env.session.tasks!.whenSettled();
    const exit10Task = exit10Env.session.tasks!.getTask(dExit10.json.data!.taskId!)!;
    expect(exit10Task.result?.ok).toBe(false);
    if (exit10Task.result && !exit10Task.result.ok) {
      expect(exit10Task.result.error.code).toBe("dreamina-credit-ceiling-exceeded");
      expect((exit10Task.result.error as { minimumCreditCeiling?: number }).minimumCreditCeiling).toBe(88);
    }

    // 3. freeform-gen 与 prepareGenerationBatch 在 Dreamina 激活时绝不回落为 mock
    const freeformPreview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: DEFAULT_IMAGE_MODEL_KEY,
      prompt: "禁止回落 mock",
      platform: "dreamina",
      references: [],
    });
    expect(freeformPreview.ok).toBe(false);
    if (!freeformPreview.ok) expect(freeformPreview.code).toBe("dreamina-batch-not-supported");

    const settingsDirNoDreamina = await makeTempDir("avw-r5a-nodreamina-");
    const settingsDreamina = createSettingsRuntime({ directory: settingsDirNoDreamina, env: {} });
    await settingsDreamina.save({ generationExtension: { enabled: true, provider: "dreamina" } });
    const managerWithDreamina = await createTaskManager({ projectRoot, settings: settingsDreamina });
    const prepDreamina = await managerWithDreamina.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "不可降级模拟", count: 1 }],
    });
    expect(prepDreamina.ok).toBe(false);
    if (!prepDreamina.ok) expect(prepDreamina.error.code).toBe("dreamina-batch-not-supported");

    const freeformDraft = await generateFreeformDraft(projectRoot, managerWithDreamina, {
      modality: "image",
      model: DEFAULT_IMAGE_MODEL_KEY,
      prompt: "不可降级模拟",
      references: [],
    });
    expect(freeformDraft.ok).toBe(false);
    if (!freeformDraft.ok) expect(freeformDraft.error.code).toBe("dreamina-batch-not-supported");

    // 4. dispatchExtensionTask 支持 429 限流退避重试且仅 1 次成功落盘
    let libAttempts = 0;
    const rateLimitStub = await startHttpServer((req, res) => {
      if (req.url?.includes("/api/task/generation/create")) {
        libAttempts += 1;
        if (libAttempts === 1) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ code: 429, msg: "rate limited" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: "lib_rl_ok" } }));
        return;
      }
      if (req.url?.includes("/api/task/generation/progress")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { progresses: [{ taskId: "lib_rl_ok", status: 2, taskResult: { images: [{ url: `${rateLimitStub.base}/out/ok.png` }] } }] } }));
        return;
      }
      if (req.url?.includes("/out/ok.png")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(buildValidMockPngBuffer(8, 8, [44, 55, 66, 255]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const rlSettingsDir = await makeTempDir("avw-r5a-rl-");
    const rlSettings = createSettingsRuntime({
      directory: rlSettingsDir,
      env: {},
      secretCodec: createAesGcmSecretCodec(randomBytes(32)),
    });
    await rlSettings.save({
      generationExtension: {
        enabled: true,
        provider: "libtv",
        libtvAccountBaseUrl: rateLimitStub.base,
        libtvCanvasBaseUrl: rateLimitStub.base,
        libtvAllowInsecureLocalHttp: true,
      },
    });
    await rlSettings.saveLibTvCredentials({ usertoken: "ut-rl-test" });
    const rlManager = await createTaskManager({ projectRoot, settings: rlSettings, generationPollIntervalMs: 5 });
    const rlDispatch = await rlManager.dispatchExtensionTask({
      providerId: "libtv",
      authorized: true,
      authorizedBy: "导演",
      category: "character",
      objectId: "阿岚",
      purpose: "主图",
      prompt: "LibTV 限流退避测试",
    });
    expect(rlDispatch.ok).toBe(true);
    if (!rlDispatch.ok) throw new Error(rlDispatch.error.message);
    await rlManager.whenSettled();
    const rlTask = rlManager.getTask(rlDispatch.data.id)!;
    expect(rlTask.lifecycleState).toBe("succeeded");
    expect(libAttempts).toBe(2);
    // F-P2-08: 缺省模型按目标平台填入 catalog 默认值而非硬编码 seedream_5.5
    expect(rlTask.generation?.item.model).toBe(DEFAULT_IMAGE_MODEL_KEY);
  });

  it("F-P1-31 / F-P1-32 / F-P1-33 / F-P2-08: 自由创作写入 drafts 并入库、媒体操作刷新项目、外部入库屏蔽受管目录与大小写变体、Mock 填默认模型", async () => {
    const projectRoot = await makeProjectFixture("fp1-31-32-33");
    const { runner } = createFakeDreaminaRunner();
    const env = await setupHttpEnv(runner);
    await env.request("POST", "/api/project/open", { path: projectRoot });

    // 1. F-P2-08 & F-P1-31: Mock 自由创作走 targetOutputDir="assets/library/drafts"，不写 素材记录/ 且写入 references.json
    await env.request("PUT", "/api/settings", { generationExtension: { enabled: true, provider: "mock" } });
    const qBody = {
      modality: "image" as const,
      category: "keyframe" as const,
      objectId: "自由创作草稿",
      purpose: "自由创作",
      prompt: "自由创作草稿输出验证",
      targetOutputDir: "assets/library/drafts" as const,
    };
    const quoteRes = await env.request<{ quoteId: string; model?: string }>("POST", "/api/extensions/generation/quote", qBody);
    expect(quoteRes.json.ok).toBe(true);
    expect(quoteRes.json.data?.model).toBe(DEFAULT_IMAGE_MODEL_KEY);
    expect(quoteRes.json.data?.model).not.toBe("seedream_5.5");

    const dispatchRes = await env.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        ...qBody,
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: 0,
        quoteId: quoteRes.json.data!.quoteId,
      },
    );
    expect(dispatchRes.json.ok).toBe(true);
    expect(dispatchRes.json.data?.accepted).toBe(true);

    await env.session.tasks!.whenSettled();
    const task = env.session.tasks!.getTask(dispatchRes.json.data!.taskId!)!;
    expect(task.lifecycleState).toBe("succeeded");
    expect(task.generation?.item.model).toBe(DEFAULT_IMAGE_MODEL_KEY);
    const draftsDir = path.join(projectRoot, "assets", "library", "drafts");
    const draftFiles = await readdir(draftsDir);
    expect(draftFiles.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(projectRoot, "素材记录", "自由创作草稿_自由创作.md"))).toBe(false);
    const refIndex = await readReferencesIndex(projectRoot);
    expect(refIndex.items.some((item) => item.relativePath.startsWith("assets/library/drafts/"))).toBe(true);

    // 2. F-P1-33: /api/media/ingest 拒绝 projectRoot 本身、.cranefilm、04_图片提示词、assets/library 及其大小写变体，允许非受管目录 外部下载
    const extDir = path.join(projectRoot, "外部下载");
    await mkdir(extDir, { recursive: true });
    await writeFile(path.join(extDir, "阿岚_主图.png"), buildValidMockPngBuffer(8, 8, [12, 34, 56, 255]));
    for (const badDir of [
      projectRoot,
      path.join(projectRoot, ".cranefilm"),
      path.join(projectRoot, ".AVW"),
      path.join(projectRoot, "assets", "library"),
      path.join(projectRoot, "Assets", "Library"),
      path.join(projectRoot, "04_图片提示词"),
      path.join(projectRoot, "内容"),
      path.join(projectRoot, "导出"),
    ]) {
      const blocked = await env.request("POST", "/api/media/ingest", { mode: "batch", sourceDir: badDir, dryRun: true });
      expect(blocked.json.ok).toBe(false);
    }
    const allowedExt = await env.request("POST", "/api/media/ingest", { mode: "batch", sourceDir: extDir, dryRun: true });
    expect(allowedExt.json.ok).toBe(true);

    // 3. F-P1-32: /api/media/variants/toggle 与 /api/media/defects 成功后触发 session.refreshProject()
    const refreshSpy = vi.spyOn(env.session, "refreshProject");
    const charMediaDir = path.join(projectRoot, "02_世界设定", "_媒体", "阿岚");
    await mkdir(charMediaDir, { recursive: true });
    const charRelPath = "02_世界设定/_媒体/阿岚/阿岚_主图_v001_c01.png";
    const charBytes = buildValidMockPngBuffer(8, 8, [33, 44, 55, 255]);
    await writeFile(path.join(projectRoot, charRelPath), charBytes);
    await writeMediaRecord(projectRoot, {
      identity: { category: "character", objectId: "阿岚", purpose: "主图" },
      displayName: "阿岚·主图",
      source: "generated",
      currentSelection: "阿岚_主图_v001_c01.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "阿岚_主图_v001_c01.png",
          relativePath: charRelPath,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true,
          taskId: "t1",
          bytes: charBytes.length,
        },
      ],
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    });
    const toggleRes = await env.request("POST", "/api/media/variants/toggle", {
      identityKey: "character:阿岚/主图",
      fileName: "阿岚_主图_v001_c01.png",
      enabled: true,
    });
    expect(toggleRes.json.ok).toBe(true);
    const defectRes = await env.request("POST", "/api/media/defects", {
      identityKey: "character:阿岚/主图",
      version: 1,
      candidate: 1,
      knownDefects: ["face_warp"],
    });
    expect(defectRes.json.ok).toBe(true);
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    refreshSpy.mockRestore();

    // F-P2-08 video default model key on mock
    expect(DEFAULT_VIDEO_MODEL_KEY.length).toBeGreaterThan(0);
  });
});
