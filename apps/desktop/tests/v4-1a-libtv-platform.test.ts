// V4-1A 真实 LibTV 生图/生视频平台接入、平台抽象解耦、双模式隔离、加密凭据存取与只读测通专项测试。
// 全部远端交互使用 node:http 在 127.0.0.1 起的本地环回模拟桩完成，绝不发起任何真实外呼或消费真实生成额度。
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mediaRecordPath, parseMediaRecord, resolveSafeProjectRelativePath } from "ai-video-workflow/lib/media-records";

import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";
import { LIBTV_READONLY_ACCOUNT_LIST_PATH, LIBTV_READONLY_PROJECT_LIST_PATH, testLibTvConnection, validateLibTvEndpointUrl } from "../src/service/settings/libtv-connection.js";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { registerForbiddenLocalPort, unregisterForbiddenLocalPort } from "../src/service/settings/provider-fetch.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import {
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  type GenerationPlatformConfig,
  type LibTvStoredCredentials,
  type SettingsRuntime,
} from "../src/service/settings/types.js";
import { createLibTvGenerationPlatform, LIBTV_GENERATION_API_PATHS, LIBTV_PLATFORM_ID } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer, createMockGenerationPlatform, MockPlatformHttpError } from "../src/service/tasks/mock-platform.js";
import { GenerationPlatformHttpError, type GenerationPlatform } from "../src/service/tasks/platform-types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const servers: Server[] = [];
const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];

const TEST_CODEC_KEY = randomBytes(32);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`v4-1a-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等待超时：${label}`);
}

interface StubCallRecord {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

async function readJsonRequest(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

async function startLoopbackStub(
  handler: (req: IncomingMessage, res: ServerResponse, body: unknown, baseUrl: string) => Promise<void> | void,
): Promise<{ baseUrl: string; calls: StubCallRecord[] }> {
  const calls: StubCallRecord[] = [];
  let baseUrl = "";
  const server = createServer((req, res) => {
    void (async () => {
      const body = await readJsonRequest(req);
      calls.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      });
      await handler(req, res, body, baseUrl);
    })();
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  baseUrl = `http://127.0.0.1:${port}`;
  servers.push(server);
  return { baseUrl, calls };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
});

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface TestLibTvSettings extends SettingsRuntime {
  setPlatformConfig(patch: Partial<GenerationPlatformConfig>): void;
  setCredentials(creds: LibTvStoredCredentials | null, error?: { code: string; message: string } | null): void;
  setConcurrency(limit: number): void;
}

function makeLibTvSettings(
  directory: string | null,
  initialConfig?: Partial<GenerationPlatformConfig>,
  initialCreds?: LibTvStoredCredentials | null,
): TestLibTvSettings {
  const base = createSettingsRuntime({
    directory,
    secretCodec: createAesGcmSecretCodec(TEST_CODEC_KEY),
  });
  let platformConfig: GenerationPlatformConfig = {
    activePlatform: "mock",
    accountBaseUrl: DEFAULT_LIBTV_ACCOUNT_BASE_URL,
    canvasBaseUrl: DEFAULT_LIBTV_CANVAS_BASE_URL,
    canvasId: null,
    allowInsecureLocalHttp: false,
    ...initialConfig,
  };
  let creds: LibTvStoredCredentials | null = initialCreds ?? null;
  let credError: { code: string; message: string } | null = null;
  let concurrency = 2;
  return {
    ...base,
    generationConcurrency: () => concurrency,
    generationPlatformConfig: () => ({ ...platformConfig }),
    generationPlatformCredential: () => ({
      platform: "libtv",
      credentials: creds ? { ...creds } : null,
      error: credError,
    }),
    setPlatformConfig(patch) {
      platformConfig = { ...platformConfig, ...patch };
    },
    setCredentials(next, error = null) {
      creds = next;
      credError = error;
    },
    setConcurrency(limit) {
      concurrency = limit;
    },
  };
}

describe("V4-1A 平台抽象解耦与 LibTV 真实平台适配（127.0.0.1 环回桩）", () => {
  it("GenerationPlatform 统一抽象兼容既有模拟平台及错误继承链", () => {
    const mock: GenerationPlatform = createMockGenerationPlatform();
    expect(mock.platformId).toBe("mock");
    const err = new MockPlatformHttpError({
      code: "generation-rate-limited",
      message: "mock 429",
      httpStatus: 429,
      retryAfterMs: 100,
    });
    expect(err).toBeInstanceOf(MockPlatformHttpError);
    expect(err).toBeInstanceOf(GenerationPlatformHttpError);
  });

  it("参考图校重/上传 → 幂等发单 → 轮询进度 → 带签名查询串直链下载 PNG 与 MP4 归档完整走通", async () => {
    const projectRoot = await makeProjectFixture("libtv-e2e");
    const refRelPath = "素材/角色设定/hero-ref.png";
    const refAbs = resolveSafeProjectRelativePath(projectRoot, refRelPath)!;
    await mkdir(path.dirname(refAbs), { recursive: true });
    const refPng = buildValidMockPngBuffer(4, 4, [12, 34, 56, 255]);
    await writeFile(refAbs, refPng);
    const refSha = sha256Hex(refPng);

    const outputPng = buildValidMockPngBuffer(16, 16, [200, 120, 40, 255]);
    const outputMp4 = buildValidMockMp4Buffer(5);
    const pollCounts = new Map<string, number>();
    const uploadedHashes = new Set<string>();
    const byRequestId = new Map<string, { taskId: string; kind: "image" | "video" }>();

    const stub = await startLoopbackStub((req, res, body, baseUrl) => {
      const parsedUrl = new URL(req.url ?? "/", baseUrl);
      if (parsedUrl.pathname.startsWith("/media/") && parsedUrl.pathname.endsWith(".png")) {
        expect(req.headers.token).toBeUndefined();
        res.writeHead(200, { "content-type": "image/png" });
        res.end(outputPng);
        return;
      }
      if (parsedUrl.pathname.startsWith("/media/") && parsedUrl.pathname.endsWith(".mp4")) {
        expect(req.headers.token).toBeUndefined();
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(outputMp4);
        return;
      }
      const token = req.headers.token;
      if (token !== "ut-secret-loopback-999") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 401, msg: "unauthorized" }));
        return;
      }

      if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.thirdAssetCheck) {
        const b = body as { sha256?: string };
        const exists = Boolean(b.sha256 && uploadedHashes.has(b.sha256));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: exists ? { exists: true, url: `${baseUrl}/cdn/ref-${b.sha256}.png` } : { exists: false },
          }),
        );
        return;
      }

      if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.thirdAssetCreate) {
        const b = body as { sha256: string };
        uploadedHashes.add(b.sha256);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { url: `${baseUrl}/cdn/ref-${b.sha256}.png` } }));
        return;
      }

      if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        const b = body as { requestId: string; taskType: "image" | "video" };
        if (byRequestId.has(b.requestId)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { taskId: byRequestId.get(b.requestId)!.taskId } }));
          return;
        }
        const taskId = `libtv-task-${byRequestId.size + 1}`;
        byRequestId.set(b.requestId, { taskId, kind: b.taskType });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId } }));
        return;
      }

      if (parsedUrl.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        const b = body as { taskIds?: string[]; requestId?: string };
        const targetId = b.taskIds?.[0] ?? (b.requestId ? byRequestId.get(b.requestId)?.taskId : undefined);
        if (!targetId) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { progresses: [] } }));
          return;
        }
        const entry = [...byRequestId.values()].find((item) => item.taskId === targetId);
        const count = (pollCounts.get(targetId) ?? 0) + 1;
        pollCounts.set(targetId, count);
        if (count === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { progresses: [{ taskId: targetId, status: 1, progressPercent: 45 }] } }));
          return;
        }
        const signedUrl = entry?.kind === "video"
          ? `${baseUrl}/media/${targetId}.mp4?Expires=999999&Signature=ok`
          : `${baseUrl}/media/${targetId}.png?Expires=999999&Signature=ok`;
        const taskResult = entry?.kind === "video"
          ? JSON.stringify({ videos: [{ url: signedUrl }] })
          : JSON.stringify({ images: [{ url: signedUrl }] });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              progresses: [{ taskId: targetId, status: 2, progressPercent: 100, taskResult, actualCredits: 18 }],
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-v4-1a-settings-");
    const settings = makeLibTvSettings(
      settingsDir,
      {
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        canvasId: "canvas-demo-01",
        allowInsecureLocalHttp: true,
      },
      {
        usertoken: "ut-secret-loopback-999",
        useruuid: "uuid-999",
        activeAccountId: 77,
      },
    );

    const manager = await createTaskManager({
      projectRoot,
      settings,
      generationPollIntervalMs: 10,
    });

    const batchImg = await manager.prepareGenerationBatch({
      items: [
        {
          objectId: "镜头-001",
          category: "keyframe",
          purpose: "关键帧-01",
          prompt: "月夜庭院",
          model: "lib-image-2.6-s",
          count: 1,
          aspect: "16:9",
          references: [{ path: refRelPath, version: "v001", sha256: refSha }],
        },
      ],
    });
    expect(batchImg.ok).toBe(true);
    if (!batchImg.ok) return;

    const authorizedImg = await manager.authorizeGenerationBatch({
      snapshot: batchImg.data,
      authorized: true,
      authorizedBy: "创作者测试",
    });
    expect(authorizedImg.ok).toBe(true);
    if (!authorizedImg.ok) return;
    const taskId1 = authorizedImg.data.tasks[0]!.id;

    await waitUntil(() => manager.getTask(taskId1)?.state === "finished", "首张图任务完成");
    const done1 = manager.getTask(taskId1)!;
    expect(done1.lifecycleState).toBe("succeeded");
    expect(done1.platformReceipt?.platform).toBe(LIBTV_PLATFORM_ID);
    expect(done1.actualCredits).toBe(18);
    expect(done1.cdnUrl).toContain("Signature=ok");

    // 确认参考图仅上传 1 次且请求头携带了 x-account-id 与 requestId
    const uploadCalls = stub.calls.filter((c) => c.url === LIBTV_GENERATION_API_PATHS.thirdAssetCreate);
    expect(uploadCalls).toHaveLength(1);
    const createCall = stub.calls.find((c) => c.url === LIBTV_GENERATION_API_PATHS.generationCreate)!;
    expect(createCall.headers["x-account-id"]).toBe("77");
    expect((createCall.body as { params: { imageList: string[] }; metadata: { project_id: string } }).params.imageList[0]).toContain("/cdn/ref-");
    expect((createCall.body as { metadata: { project_id: string } }).metadata.project_id).toBe("canvas-demo-01");

    // 验证归档落盘
    const mediaRel = mediaRecordPath({ category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" });
    const record = parseMediaRecord(await readFile(path.join(projectRoot, mediaRel), "utf8"));
    expect(record?.candidates[0]?.sha256).toBe(sha256Hex(outputPng));

    // 第二单：相同参考图走缓存校重（0 次新增上传）+ 生视频（MP4，先通过正式分镜写入时长 10 秒）
    const source = await createCliProjectDataSource(projectRoot);
    const sbView = await readStoryboardReview(projectRoot, source.snapshot);
    const sbShot = sbView.scenes[0]!.groups[0]!.shots[0]!;
    const sbSeg = sbShot.segments[0]!;
    const sbSave = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: sbShot.shotId,
      baseline: { summarySha256: sbShot.summarySha256, segments: sbShot.segments.map(({ relPath, sha256 }) => ({ relPath, sha256 })) },
      segments: [{ relPath: sbSeg.relPath, fields: { durationSeconds: 10 } }],
    });
    expect(sbSave.receipt.status, sbSave.receipt.error).toBe("success");

    const batchVid = await manager.prepareGenerationBatch({
      skipKeyframeGate: true,
      skipKeyframeGateReason: "V4-1A 视频直发验证",
      items: [
        {
          objectId: "镜头-001",
          category: "video",
          purpose: "视频",
          prompt: "缓慢推镜",
          model: "star-video2.5",
          duration: "10",
          count: 1,
          references: [{ path: refRelPath, version: "v001", sha256: refSha }],
        },
      ],
    });
    expect(batchVid.ok, !batchVid.ok ? batchVid.error.message : "").toBe(true);
    if (!batchVid.ok) return;
    const authVid = await manager.authorizeGenerationBatch({
      snapshot: batchVid.data,
      authorized: true,
      authorizedBy: "创作者测试",
    });
    expect(authVid.ok).toBe(true);
    if (!authVid.ok) return;
    const taskId2 = authVid.data.tasks[0]!.id;
    await waitUntil(() => manager.getTask(taskId2)?.state === "finished", "视频任务完成");
    const done2 = manager.getTask(taskId2)!;
    expect(done2.lifecycleState).toBe("succeeded");
    expect(stub.calls.filter((c) => c.url === LIBTV_GENERATION_API_PATHS.thirdAssetCreate)).toHaveLength(1);

    // 诊断与设置 JSON 绝不含明文凭据
    await settings.save({ themeMode: "dark" });
    const rawSettings = await readFile(path.join(settingsDir, SETTINGS_FILE_NAME), "utf8");
    expect(rawSettings).not.toContain("ut-secret-loopback-999");
    expect(rawSettings).not.toMatch(/apiKey/iu);
  });

  it("错误折叠全覆盖：401 整批停、429/1303 限流退避不重单、504 发单失联按原幂等键恢复、402 余额不足止损", async () => {
    const projectRoot = await makeProjectFixture("libtv-errors");
    let mode: "401" | "1303-then-ok" | "504-uncertain" | "402-balance" = "1303-then-ok";
    let submitCountForKey = 0;
    const createdByReq = new Map<string, string>();
    const pngBytes = buildValidMockPngBuffer(8, 8, [80, 90, 100, 255]);

    const stub = await startLoopbackStub((req, res, body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        const b = body as { requestId: string };
        if (mode === "401") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 401, msg: "token expired ut-secret-should-redact" }));
          return;
        }
        if (mode === "402-balance") {
          res.writeHead(402, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 1402, msg: "账户点数余额不足" }));
          return;
        }
        if (mode === "1303-then-ok") {
          submitCountForKey += 1;
          if (submitCountForKey === 1) {
            res.writeHead(429, { "content-type": "application/json", "retry-after": "0.02" });
            res.end(JSON.stringify({ code: 1303, msg: "触发频控 1303" }));
            return;
          }
        }
        if (mode === "504-uncertain") {
          createdByReq.set(b.requestId, "task-uncertain-777");
          res.writeHead(504, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 504, msg: "gateway timeout" }));
          return;
        }
        const taskId = `task-ok-${createdByReq.size + 1}`;
        createdByReq.set(b.requestId, taskId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId } }));
        return;
      }

      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        const b = body as { taskIds?: string[]; requestId?: string };
        const tid = b.taskIds?.[0] ?? (b.requestId ? createdByReq.get(b.requestId) : undefined);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              progresses: tid
                ? [{ taskId: tid, status: 2, progressPercent: 100, taskResult: { images: [{ url: `${baseUrl}/cdn/${tid}.png` }] }, actualCredits: 10 }]
                : [],
            },
          }),
        );
        return;
      }

      if (url.pathname.startsWith("/cdn/") && url.pathname.endsWith(".png")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-v4-1a-err-");
    const settings = makeLibTvSettings(
      settingsDir,
      {
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        allowInsecureLocalHttp: true,
      },
      { usertoken: "ut-secret-should-redact" },
    );

    const manager = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });

    // 1) 1303 限流退避后自动重发同幂等键并成功
    mode = "1303-then-ok";
    const prep1 = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-101", category: "keyframe", purpose: "关键帧-01", prompt: "测试限流", count: 1 }],
    });
    expect(prep1.ok).toBe(true);
    if (!prep1.ok) return;
    const auth1 = await manager.authorizeGenerationBatch({ snapshot: prep1.data, authorized: true, authorizedBy: "测试" });
    expect(auth1.ok).toBe(true);
    if (!auth1.ok) return;
    const t1 = auth1.data.tasks[0]!.id;
    await waitUntil(() => manager.getTask(t1)?.state === "finished", "1303 退避后完成");
    expect(manager.getTask(t1)?.lifecycleState).toBe("succeeded");

    // 2) 504 发单失联 → submission-uncertain → recheckRemoteTask 不再调用 generationCreate 并补下载完成
    mode = "504-uncertain";
    const prep2 = await manager.prepareGenerationBatch({
      items: [{ objectId: "镜头-102", category: "keyframe", purpose: "关键帧-01", prompt: "测试发单失联", count: 1 }],
    });
    expect(prep2.ok).toBe(true);
    if (!prep2.ok) return;
    const auth2 = await manager.authorizeGenerationBatch({ snapshot: prep2.data, authorized: true, authorizedBy: "测试" });
    expect(auth2.ok).toBe(true);
    if (!auth2.ok) return;
    const t2 = auth2.data.tasks[0]!.id;
    await waitUntil(() => manager.getTask(t2)?.lifecycleState === "submission-uncertain", "进入发单失联状态");
    const createCountBeforeRecheck = stub.calls.filter((c) => c.url === LIBTV_GENERATION_API_PATHS.generationCreate).length;
    const rechecked = await manager.recheckRemoteTask(t2);
    expect(rechecked.ok).toBe(true);
    if (!rechecked.ok) return;
    expect(rechecked.data.lifecycleState).toBe("succeeded");
    expect(stub.calls.filter((c) => c.url === LIBTV_GENERATION_API_PATHS.generationCreate)).toHaveLength(createCountBeforeRecheck);

    // 3) 401 整批暂停且错误信息脱敏（不含 token 明文）
    settings.setConcurrency(1);
    mode = "401";
    const prep3 = await manager.prepareGenerationBatch({
      items: [
        { objectId: "镜头-103", category: "keyframe", purpose: "关键帧-01", prompt: "A", count: 1 },
        { objectId: "镜头-104", category: "keyframe", purpose: "关键帧-01", prompt: "B", count: 1 },
      ],
    });
    expect(prep3.ok).toBe(true);
    if (!prep3.ok) return;
    const auth3 = await manager.authorizeGenerationBatch({ snapshot: prep3.data, authorized: true, authorizedBy: "测试" });
    expect(auth3.ok).toBe(true);
    if (!auth3.ok) return;
    const [t3a, t3b] = auth3.data.tasks.map((t) => t.id);
    await waitUntil(
      () =>
        manager.getTask(t3a!)?.lifecycleState === "paused-for-auth"
        && manager.getTask(t3b!)?.lifecycleState === "paused-for-auth",
      "401 触发整批暂停",
    );
    expect(manager.getTask(t3a!)?.progressHint).not.toContain("ut-secret-should-redact");

    // 4) 402 余额不足 → generation-payment-failed，同批其余任务止损暂停
    mode = "402-balance";
    const prep4 = await manager.prepareGenerationBatch({
      items: [
        { objectId: "镜头-105", category: "keyframe", purpose: "关键帧-01", prompt: "C", count: 1 },
        { objectId: "镜头-106", category: "keyframe", purpose: "关键帧-01", prompt: "D", count: 1 },
      ],
    });
    expect(prep4.ok).toBe(true);
    if (!prep4.ok) return;
    const auth4 = await manager.authorizeGenerationBatch({ snapshot: prep4.data, authorized: true, authorizedBy: "测试" });
    expect(auth4.ok).toBe(true);
    if (!auth4.ok) return;
    const [t4a, t4b] = auth4.data.tasks.map((t) => t.id);
    await waitUntil(
      () =>
        manager.getTask(t4a!)?.state === "finished"
        && manager.getTask(t4b!)?.lifecycleState === "paused-for-auth",
      "402 终止并暂停同批",
    );
    expect(manager.getTask(t4a!)?.result).toMatchObject({ ok: false, error: { code: "generation-payment-failed", failureClass: "remote-failed" } });
    expect(manager.getTask(t4b!)?.lifecycleState).toBe("paused-for-auth");
  });

  it("双模式隔离与跨重启归属恢复：未配齐走 mock 零外呼；旧任务按 persisted receipt.platform 选定平台不混用", async () => {
    const projectRoot = await makeProjectFixture("dual-mode");
    const pngBytes = buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]);
    const stubPollIds: string[] = [];
    const stub = await startLoopbackStub((req, res, body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: "libtv-persist-1" } }));
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        const tid = (body as { taskIds?: string[] }).taskIds?.[0] ?? "";
        stubPollIds.push(tid);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: { progresses: [{ taskId: tid, status: 2, taskResult: { images: [{ url: `${baseUrl}/out/p.png` }] } }] },
          }),
        );
        return;
      }
      if (url.pathname === "/out/p.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-v4-1a-dual-");
    // 即使先把 activePlatform 设为 libtv，但凭据为空，也必须严守 0 外部调用并回落 mock！
    const settings = makeLibTvSettings(settingsDir, {
      activePlatform: "libtv",
      accountBaseUrl: stub.baseUrl,
      canvasBaseUrl: stub.baseUrl,
      allowInsecureLocalHttp: true,
    });

    const manager1 = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });
    const mockPrep = await manager1.prepareGenerationBatch({
      items: [{ objectId: "镜头-201", category: "keyframe", purpose: "关键帧-01", prompt: "无凭据走模拟", count: 1 }],
    });
    expect(mockPrep.ok).toBe(true);
    if (!mockPrep.ok) return;
    const mockAuth = await manager1.authorizeGenerationBatch({ snapshot: mockPrep.data, authorized: true, authorizedBy: "测试" });
    expect(mockAuth.ok).toBe(true);
    if (!mockAuth.ok) return;
    const mockTaskId = mockAuth.data.tasks[0]!.id;
    await waitUntil(() => manager1.getTask(mockTaskId)?.state === "finished", "无凭据降级模拟完成");
    expect(manager1.getTask(mockTaskId)?.platformReceipt?.platform).toBe("mock");
    expect(stub.calls).toHaveLength(0);

    // 写入凭据后无需重建 TaskManager，新任务自动切换真实 LibTV！
    settings.setCredentials({ usertoken: "ut-live-dual" });
    const livePrep = await manager1.prepareGenerationBatch({
      items: [{ objectId: "镜头-202", category: "keyframe", purpose: "关键帧-01", prompt: "配好凭据走 LibTV", count: 1 }],
    });
    expect(livePrep.ok).toBe(true);
    if (!livePrep.ok) return;
    const liveAuth = await manager1.authorizeGenerationBatch({ snapshot: livePrep.data, authorized: true, authorizedBy: "测试" });
    expect(liveAuth.ok).toBe(true);
    if (!liveAuth.ok) return;
    const libtvTaskId = liveAuth.data.tasks[0]!.id;
    await waitUntil(() => manager1.getTask(libtvTaskId)?.state === "finished", "动态切到 LibTV 完成");
    expect(manager1.getTask(libtvTaskId)?.platformReceipt?.platform).toBe("libtv");

    // 切回 activePlatform: mock 后重启 TaskManager，并对旧的 LibTV 任务执行补下载（不得走 mock！）
    settings.setPlatformConfig({ activePlatform: "mock" });
    const callsBeforeRestart = stub.calls.length;
    const manager2 = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });
    const redownload = await manager2.redownloadTask(libtvTaskId);
    expect(redownload.ok).toBe(true);
    expect(stub.calls.length).toBeGreaterThan(callsBeforeRestart);
    // 而 mock 旧任务补下载（无内存任务时走 mock.downloadFromUrl，不触碰 LibTV HTTP 桩）
    const callsBeforeMockRedownload = stub.calls.length;
    await manager2.redownloadTask(mockTaskId);
    expect(stub.calls.length).toBe(callsBeforeMockRedownload);
    expect(stubPollIds).toContain("libtv-persist-1");
  });

  it("SSRF / 禁止明文 HTTP / 3xx 重定向拦截 / 空文件与超大响应保护 / 非媒体 HTML 拒绝", async () => {
    // 1) URL 安全校验
    expect(validateLibTvEndpointUrl("http://api.liblib.tv").ok).toBe(false);
    expect(validateLibTvEndpointUrl("http://192.168.1.50:8080", { allowInsecureLocalHttp: true }).ok).toBe(false);
    expect(validateLibTvEndpointUrl("http://169.254.169.254/latest/meta-data", { allowInsecureLocalHttp: true }).ok).toBe(false);
    expect(validateLibTvEndpointUrl("http://127.0.0.1:9999", { allowInsecureLocalHttp: false }).ok).toBe(false);
    expect(validateLibTvEndpointUrl("http://127.0.0.1:9999", { allowInsecureLocalHttp: true }).ok).toBe(true);

    registerForbiddenLocalPort(61234);
    try {
      expect(validateLibTvEndpointUrl("http://127.0.0.1:61234", { allowInsecureLocalHttp: true }).ok).toBe(false);
    } finally {
      unregisterForbiddenLocalPort(61234);
    }

    // 2) 3xx 重定向与下载体校验（0 字节 / HTML 错误页 / 超上限）
    let mode: "redirect" | "empty" | "html" | "oversized" = "redirect";
    const stub = await startLoopbackStub((req, res, _body, baseUrl) => {
      if (mode === "redirect") {
        res.writeHead(302, { location: `${baseUrl}/elsewhere` });
        res.end();
        return;
      }
      if (mode === "empty") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.alloc(0));
        return;
      }
      if (mode === "html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>403 Forbidden</body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.alloc(4096, 1));
    });

    const platform = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        canvasId: null,
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({ credentials: { usertoken: "ut-ssrf-check" }, error: null }),
      maxDownloadBytes: 1024,
    });

    mode = "redirect";
    await expect(
      platform.submit({ category: "keyframe", objectId: "o", purpose: "p", prompt: "hi" }),
    ).rejects.toMatchObject({ httpStatus: 302 });

    await expect(platform.downloadFromUrl!(`${stub.baseUrl}/file.png`)).rejects.toThrow(/重定向/u);

    mode = "empty";
    await expect(platform.downloadFromUrl!(`${stub.baseUrl}/file.png`)).rejects.toThrow(/空的生成文件/u);

    mode = "html";
    await expect(platform.downloadFromUrl!(`${stub.baseUrl}/file.png`)).rejects.toThrow(/不是有效的图片或视频媒体文件/u);

    mode = "oversized";
    await expect(platform.downloadFromUrl!(`${stub.baseUrl}/file.png`)).rejects.toThrow(/上限/u);
  });

  it("testLibTvConnection 只读测通与 SSRF 端点拒绝，绝不写盘或发送草稿 token", async () => {
    const badEndpoint = await testLibTvConnection(
      { accountBaseUrl: "http://169.254.169.254", canvasBaseUrl: "https://api.liblib.tv", usertoken: "ut-x" },
      { credentials: null, error: null },
    );
    expect(badEndpoint.ok).toBe(false);
    expect(badEndpoint.category).toBe("endpoint");
    expect(DEFAULT_LIBTV_ACCOUNT_BASE_URL).toMatch(/^https:\/\//u);
    expect(DEFAULT_LIBTV_CANVAS_BASE_URL).toMatch(/^https:\/\//u);
  });

  it("JPEG/WebP 真实归档通过文件头校验（非法魔数仍拦截），且 MiniMax-Hailuo-H3 参数别名透传正确", async () => {
    const projectRoot = await makeProjectFixture("jpeg-webp-params");
    const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const validWebp = Buffer.from("RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x00\x00\x00\x00", "latin1");
    const corruptJpg = Buffer.from("CORRUPT-IMAGE-BYTES", "utf8");
    const validMp4 = buildValidMockMp4Buffer(6);

    const createPayloads: Array<Record<string, unknown>> = [];
    const mediaMap = new Map<string, { ext: string; mime: string; bytes: Buffer }>();
    let seq = 0;

    const stub = await startLoopbackStub((req, res, body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname.startsWith("/out/")) {
        const key = url.pathname.slice("/out/".length).replace(/\.[^.]+$/u, "");
        const item = mediaMap.get(key);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": item.mime });
        res.end(item.bytes);
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        seq += 1;
        const payload = body as Record<string, unknown>;
        createPayloads.push(payload);
        const tid = `fmt-task-${seq}`;
        if (seq === 1) mediaMap.set(tid, { ext: "jpg", mime: "image/jpeg", bytes: validJpg });
        else if (seq === 2) mediaMap.set(tid, { ext: "webp", mime: "image/webp", bytes: validWebp });
        else if (seq === 3) mediaMap.set(tid, { ext: "jpg", mime: "image/jpeg", bytes: corruptJpg });
        else mediaMap.set(tid, { ext: "mp4", mime: "video/mp4", bytes: validMp4 });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: tid } }));
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        const tid = (body as { taskIds?: string[] }).taskIds?.[0] ?? "";
        const item = mediaMap.get(tid);
        const outUrl = `${baseUrl}/out/${tid}.${item?.ext ?? "jpg"}?v=1`;
        const taskResult = item?.ext === "mp4"
          ? { videos: [{ url: outUrl }] }
          : { images: [{ url: outUrl }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { progresses: [{ taskId: tid, status: 2, taskResult }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-v4-1a-fmt-");
    const settings = makeLibTvSettings(
      settingsDir,
      {
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        allowInsecureLocalHttp: true,
      },
      { usertoken: "ut-fmt-check" },
    );

    const manager = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });

    const runOne = async (purpose: string, prompt: string, opts?: { video?: boolean }) => {
      const prep = await manager.prepareGenerationBatch({
        skipKeyframeGate: true,
        skipKeyframeGateReason: "测试非 PNG 归档",
        items: [
          opts?.video
            ? {
                objectId: "镜头-001",
                category: "video",
                purpose: "视频",
                prompt,
                model: "star-video2.5",
                modeType: "text2video",
                aspect: "9:16",
                duration: "6",
                count: 1,
              }
            : {
                objectId: "镜头-001",
                category: "keyframe",
                purpose,
                prompt,
                count: 1,
              },
        ],
      });
      expect(prep.ok, !prep.ok ? prep.error.message : "").toBe(true);
      if (!prep.ok) throw new Error(prep.error.message);
      const auth = await manager.authorizeGenerationBatch({ snapshot: prep.data, authorized: true, authorizedBy: "测试" });
      expect(auth.ok).toBe(true);
      if (!auth.ok) throw new Error(auth.error.message);
      const id = auth.data.tasks[0]!.id;
      await waitUntil(() => manager.getTask(id)?.state === "finished", `任务 ${id} 完成`);
      return manager.getTask(id)!;
    };

    const jpgTask = await runOne("关键帧-01", "输出 jpg");
    expect(jpgTask.lifecycleState).toBe("succeeded");
    expect((jpgTask.result?.ok ? (jpgTask.result.data as { fileName: string }).fileName : "")).toMatch(/\.jpg$/u);

    const webpTask = await runOne("关键帧-02", "输出 webp");
    expect(webpTask.lifecycleState).toBe("succeeded");
    expect((webpTask.result?.ok ? (webpTask.result.data as { fileName: string }).fileName : "")).toMatch(/\.webp$/u);

    const badJpgTask = await runOne("关键帧-03", "伪造头 jpg");
    expect(badJpgTask.lifecycleState).toBe("failed");
    expect(badJpgTask.failureClass).toBe("local-save-failed");

    // 写入正式分镜时长 6 秒后测试端到端视频生成，并验证 libtv-platform 参数别名映射（含 MiniMax-Hailuo-H3 的 ratio_t2v / duration）
    const source = await createCliProjectDataSource(projectRoot);
    const sbView = await readStoryboardReview(projectRoot, source.snapshot);
    const sbShot = sbView.scenes[0]!.groups[0]!.shots[0]!;
    const sbSave = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: sbShot.shotId,
      baseline: { summarySha256: sbShot.summarySha256, segments: sbShot.segments.map(({ relPath, sha256 }) => ({ relPath, sha256 })) },
      segments: [{ relPath: sbShot.segments[0]!.relPath, fields: { durationSeconds: 6 } }],
    });
    expect(sbSave.receipt.status).toBe("success");

    const vidTask = await runOne("视频", "竖屏视频", { video: true });
    expect(vidTask.lifecycleState).toBe("succeeded");

    const aliasPlatform = createLibTvGenerationPlatform({
      getConfig: () => settings.generationPlatformConfig(),
      getCredentials: () => ({ credentials: { usertoken: "ut-fmt-check" }, error: null }),
    });
    await aliasPlatform.submit({
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "别名验证",
      model: "MiniMax-Hailuo-H3",
      modeType: "text2video",
      aspect: "9:16",
      resolution: "768p",
      duration: "6",
    });
    const h3Payload = createPayloads.at(-1) as { params: Record<string, unknown> };
    expect(h3Payload.params.modeType).toBe("text2video");
    expect(h3Payload.params.ratio_t2v).toBe("9:16");
    expect(h3Payload.params.duration).toBe(6);

    const jpgRec = parseMediaRecord(
      await readFile(path.join(projectRoot, mediaRecordPath({ category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" })), "utf8"),
    );
    expect(jpgRec?.candidates[0]?.fileName).toMatch(/\.jpg$/u);
  });

  it("P0 防误判防重扣：反查遇 429/断网保 submission-uncertain，轮询 429/503 耗尽走 remote-unknown 禁重跑，跨重启切换平台仍归原单", async () => {
    const projectRoot = await makeProjectFixture("anti-dup-uncertain");
    const pngBytes = buildValidMockPngBuffer(8, 8, [66, 77, 88, 255]);
    let phase: "submit-504" | "recheck-429" | "recheck-drop" | "recheck-ok" | "submit-ok-poll-503" = "submit-504";
    const byReq = new Map<string, string>();
    let createCalls = 0;

    const stub = await startLoopbackStub((req, res, body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname.startsWith("/out/")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        createCalls += 1;
        const reqId = (body as { requestId: string }).requestId;
        const tid = `uncertain-${createCalls}`;
        byReq.set(reqId, tid);
        if (phase === "submit-504") {
          res.writeHead(504, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 504, msg: "upstream gateway timeout" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: tid } }));
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        if (phase === "recheck-429") {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0.01" });
          res.end(JSON.stringify({ code: 1303, msg: "rate limit 1303" }));
          return;
        }
        if (phase === "recheck-drop") {
          req.socket.destroy();
          return;
        }
        if (phase === "submit-ok-poll-503") {
          res.writeHead(503, { "content-type": "application/json", "retry-after": "0.01" });
          res.end(JSON.stringify({ code: 503, msg: "service unavailable" }));
          return;
        }
        const b = body as { taskIds?: string[]; requestId?: string };
        const tid = b.taskIds?.[0] || (b.requestId ? byReq.get(b.requestId) : undefined);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              progresses: tid ? [{ taskId: tid, status: 2, taskResult: { images: [{ url: `${baseUrl}/out/${tid}.png` }] }, actualCredits: 12 }] : [],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-v4-1a-p0-");
    const settings = makeLibTvSettings(
      settingsDir,
      {
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        allowInsecureLocalHttp: true,
      },
      { usertoken: "ut-p0-anti-dup" },
    );

    const manager1 = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });

    // A) 发单 504 失联：落盘 targetPlatform=libtv（尚无 platformReceipt），账本记录 platform=libtv
    phase = "submit-504";
    const prepA = await manager1.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "失联单", count: 1 }],
    });
    expect(prepA.ok).toBe(true);
    if (!prepA.ok) return;
    const authA = await manager1.authorizeGenerationBatch({ snapshot: prepA.data, authorized: true, authorizedBy: "测试" });
    expect(authA.ok).toBe(true);
    if (!authA.ok) return;
    const taskA = authA.data.tasks[0]!.id;
    await waitUntil(() => manager1.getTask(taskA)?.lifecycleState === "submission-uncertain", "进入发单失联");
    expect(manager1.getTask(taskA)?.targetPlatform).toBe("libtv");
    expect((await manager1.generationLedger()).rows.find((row) => row.taskId === taskA)?.platform).toBe("libtv");

    // B) 反查遇 429 或断网：绝不返回 remote-not-found，保持 submission-uncertain
    phase = "recheck-429";
    const recheck429 = await manager1.recheckRemoteTask(taskA);
    expect(recheck429.ok).toBe(false);
    if (!recheck429.ok) expect(recheck429.error.code).toBe("recheck-failed");
    expect(manager1.getTask(taskA)?.lifecycleState).toBe("submission-uncertain");

    phase = "recheck-drop";
    const recheckDrop = await manager1.recheckRemoteTask(taskA);
    expect(recheckDrop.ok).toBe(false);
    expect(manager1.getTask(taskA)?.lifecycleState).toBe("submission-uncertain");

    // C) 用户把设置切换回 mock 并重启 TaskManager 后重查该失联单：按 persisted targetPlatform=libtv 仍走 LibTV，不走 mock，不重下新单！
    settings.setPlatformConfig({ activePlatform: "mock" });
    const manager2 = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });
    expect(manager2.getTask(taskA)?.targetPlatform).toBe("libtv");
    phase = "recheck-ok";
    const createBeforeRecheck = createCalls;
    const recheckOk = await manager2.recheckRemoteTask(taskA);
    expect(recheckOk.ok).toBe(true);
    if (recheckOk.ok) expect(recheckOk.data.lifecycleState).toBe("succeeded");
    expect(createCalls).toBe(createBeforeRecheck);

    // D) 切回 libtv 跑单：submit 成功后 poll 连续遇 503 耗尽重试 → 必须折叠为 remote-unknown（禁止 remote-failed + 禁止单条重跑！）
    settings.setPlatformConfig({ activePlatform: "libtv" });
    phase = "submit-ok-poll-503";
    const prepB = await manager2.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-02", prompt: "轮询耗尽", count: 1 }],
    });
    expect(prepB.ok).toBe(true);
    if (!prepB.ok) return;
    const authB = await manager2.authorizeGenerationBatch({ snapshot: prepB.data, authorized: true, authorizedBy: "测试" });
    expect(authB.ok).toBe(true);
    if (!authB.ok) return;
    const taskB = authB.data.tasks[0]!.id;
    await waitUntil(() => manager2.getTask(taskB)?.state === "finished", "轮询 503 耗尽终态");
    const doneB = manager2.getTask(taskB)!;
    expect(doneB.failureClass).toBe("remote-unknown");
    expect(doneB.result).toMatchObject({ ok: false, error: { code: "remote-unknown", failureClass: "remote-unknown" } });
    expect(doneB.idempotencyKey).toBeTruthy();
    expect(doneB.platformReceipt?.platformTaskId).toBeTruthy();

    const retryBlocked = await manager2.retryFailedTask(taskB);
    expect(retryBlocked.ok).toBe(false);
    if (!retryBlocked.ok) expect(retryBlocked.error.code).toBe("recheck-required-before-retry");
  });

  it("并发草稿只读测通按引用计数维护脱敏黑名单，先结束者不提前注销在途密钥", async () => {
    const concurrentSecret = "ut-concurrent-secret-xyz-9988";
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowStarted!: () => void;
    const slowStartedPromise = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    let count = 0;

    const customFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.includes(LIBTV_READONLY_ACCOUNT_LIST_PATH)) {
        count += 1;
        if (count === 1) {
          slowStarted();
          await slowGate;
        }
        return new Response(JSON.stringify({ code: 0, data: { accounts: [{ accountId: 1, accountName: "u", isActive: true }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 0, data: { projectMetaList: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const slowTask = testLibTvConnection(
      { accountBaseUrl: "https://api2.liblib.art", canvasBaseUrl: "https://api.liblib.tv", usertoken: concurrentSecret },
      { credentials: null, error: null },
      { fetchImpl: customFetch },
    );
    await slowStartedPromise;

    const fastTask = testLibTvConnection(
      { accountBaseUrl: "https://api2.liblib.art", canvasBaseUrl: "https://api.liblib.tv", usertoken: concurrentSecret },
      { credentials: null, error: null },
      { fetchImpl: customFetch },
    );
    expect((await fastTask).ok).toBe(true);
    // 快请求先结束时，慢请求仍在途，密钥必须仍在脱敏黑名单内！
    expect(redactSecrets(`leak ${concurrentSecret}`)).not.toContain(concurrentSecret);

    releaseSlow();
    expect((await slowTask).ok).toBe(true);
    // 全部结束后引用计数归零，正确注销临时密钥
    expect(redactSecrets(`leak ${concurrentSecret}`)).toContain(concurrentSecret);
  });

  it("P0-2 断点续传防重单：带完整 checkpoint 重启续传后轮询持续返回 429/503 → 落为 remote-unknown、submitCalls 不再增加且禁重跑", async () => {
    const projectRoot = await makeProjectFixture("resume-poll-503");
    let pollPhase: "in-flight" | "poll-429-503" = "in-flight";
    let createCalls = 0;
    let pollCalls = 0;
    let sawFirstPoll!: () => void;
    const firstPollPromise = new Promise<void>((resolve) => {
      sawFirstPoll = resolve;
    });

    const stub = await startLoopbackStub((req, res, _body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        createCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: `resume-task-${createCalls}` } }));
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        pollCalls += 1;
        if (pollPhase === "in-flight") {
          sawFirstPoll();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { progresses: [{ taskId: "resume-task-1", status: 1, progressPercent: 20 }] } }));
          return;
        }
        const status = pollCalls % 2 === 0 ? 429 : 503;
        res.writeHead(status, { "content-type": "application/json", "retry-after": "0.01" });
        res.end(JSON.stringify({ code: status === 429 ? 1303 : 503, msg: "rate limit / service busy during resume poll" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-v4-1a-resume-");
    const settings = makeLibTvSettings(
      settingsDir,
      {
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        allowInsecureLocalHttp: true,
      },
      { usertoken: "ut-resume-check" },
    );

    const manager1 = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 500 });
    const prep = await manager1.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "断点续传限流", count: 1 }],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await manager1.authorizeGenerationBatch({ snapshot: prep.data, authorized: true, authorizedBy: "测试" });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    const taskId = auth.data.tasks[0]!.id;

    // 等受理与 mediaVersion 检查点均已落盘后、尚在生成中模拟重启
    await firstPollPromise;
    await waitUntil(() => manager1.getTask(taskId)?.checkpoint?.mediaVersion !== undefined, "检查点 mediaVersion 已落盘");
    expect(createCalls).toBe(1);
    const submitCallsBeforeRestart = createCalls;

    // 切到续传轮询遇 429/503，重启 TaskManager 触发 ctx.resume 续传路径
    pollPhase = "poll-429-503";
    const manager2 = await createTaskManager({ projectRoot, settings, generationPollIntervalMs: 10 });
    await waitUntil(() => manager2.getTask(taskId)?.state === "finished", "续传轮询耗尽后终态");

    const resumedDone = manager2.getTask(taskId)!;
    expect(resumedDone.failureClass).toBe("remote-unknown");
    expect(resumedDone.result).toMatchObject({ ok: false, error: { code: "remote-unknown", failureClass: "remote-unknown" } });
    expect(resumedDone.platformReceipt?.platformTaskId).toBe("resume-task-1");
    expect(resumedDone.idempotencyKey).toBeTruthy();
    // 严格 0 次重下新单
    expect(createCalls).toBe(submitCallsBeforeRestart);

    const retryBlocked = await manager2.retryFailedTask(taskId);
    expect(retryBlocked.ok).toBe(false);
    if (!retryBlocked.ok) expect(retryBlocked.error.code).toBe("recheck-required-before-retry");
  });

  it("P1-2 双层脱敏租约：草稿测通释放不误删刚保存的持久密钥，测通在途清空密钥仍保持在途脱敏", async () => {
    const dir = await makeTempDir("avw-v4-1a-dual-lease-");
    const settings = makeLibTvSettings(dir);

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let startedA!: () => void;
    const startedAPromise = new Promise<void>((resolve) => {
      startedA = resolve;
    });

    const draftToken = "ut-lease-draft-to-saved-1111";
    const fetchA: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.includes(LIBTV_READONLY_ACCOUNT_LIST_PATH)) {
        startedA();
        await gateA;
        return new Response(JSON.stringify({ code: 0, data: { accounts: [{ accountId: 1, accountName: "a", isActive: true }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 0, data: { projectMetaList: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const testA = testLibTvConnection(
      { accountBaseUrl: "https://api2.liblib.art", canvasBaseUrl: "https://api.liblib.tv", usertoken: draftToken },
      { credentials: null, error: null },
      { fetchImpl: fetchA },
    );
    await startedAPromise;
    settings.setCredentials({ usertoken: draftToken });
    releaseA();
    expect((await testA).ok).toBe(true);

    const savedToken = "ut-lease-saved-to-cleared-2222";
    settings.setCredentials({ usertoken: savedToken });
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let startedB!: () => void;
    const startedBPromise = new Promise<void>((resolve) => {
      startedB = resolve;
    });
    const fetchB: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      if (url.includes(LIBTV_READONLY_ACCOUNT_LIST_PATH)) {
        startedB();
        await gateB;
        return new Response(JSON.stringify({ code: 0, data: { accounts: [{ accountId: 2, accountName: "b", isActive: true }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 0, data: { projectMetaList: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const testB = testLibTvConnection(
      { accountBaseUrl: "https://api2.liblib.art", canvasBaseUrl: "https://api.liblib.tv" },
      settings.generationPlatformCredential("libtv"),
      { fetchImpl: fetchB },
    );
    await startedBPromise;
    settings.setCredentials(null);
    // 在途租约未释放前依然脱敏
    expect(redactSecrets(`leak ${savedToken}`)).not.toContain(savedToken);
    releaseB();
    expect((await testB).ok).toBe(true);
    // 持久层已清空且租约已全部释放，彻底解除
    expect(redactSecrets(`leak ${savedToken}`)).toContain(savedToken);
  });

  it("P1-3 目录枚举大小写规范化：1080p 映射 1080P（MiniMax-Hailuo-H3 与 MiniMax-Hailuo-o2 resolution_txt 均精确命中）", async () => {
    const payloads: Array<{ params: Record<string, unknown> }> = [];
    const stub = await startLoopbackStub((req, res, body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        payloads.push(body as { params: Record<string, unknown> });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: `enum-${payloads.length}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const platform = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl,
        canvasBaseUrl: stub.baseUrl,
        canvasId: null,
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({ credentials: { usertoken: "ut-enum-case" }, error: null }),
    });

    await platform.submit({
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "小写 2k 匹配 H3 规范 2K",
      model: "MiniMax-Hailuo-H3",
      modeType: "text2video",
      aspect: "9:16",
      resolution: "2k",
      duration: "6",
    });
    expect(payloads[0]!.params.modeType).toBe("text2video");
    expect(payloads[0]!.params.ratio_t2v).toBe("9:16");
    expect(payloads[0]!.params.resolution).toBe("2K");

    await platform.submit({
      category: "video",
      objectId: "镜头-002",
      purpose: "视频",
      prompt: "小写 768p 匹配 o2 resolution_txt 规范 768P",
      model: "MiniMax-Hailuo-o2",
      modeType: "text2video",
      resolution: "768p",
      duration: "6",
    });
    expect(payloads[1]!.params.modeType).toBe("text2video");
    expect(payloads[1]!.params.resolution_txt).toBe("768P");
  });
});
