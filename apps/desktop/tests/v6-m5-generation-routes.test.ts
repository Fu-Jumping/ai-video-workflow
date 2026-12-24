// V6-M5 Wave 2A 生成扩展 HTTP 路由与前端客户端完整集成测试（零真实额度、零真实外部请求）：
// 1. 默认关闭态、路由访问矩阵（401/405）及 V6-M1 已下线路由（/api/settings/generation-platform、/api/generate）拒访；
// 2. PUT /api/settings 开启即梦扩展 + 本地 Node 桩 CLI（经 AVW_DREAMINA_CLI_PATH）完整跑通
//    auth/start → auth/wait → canvas/bind → models → quote（严格 0 扣费）→ 未授权拒绝 dispatch → 授权 dispatch 落盘归档入暗房队列；
// 3. 免重启切换 Mock 平台全流程生成并归档；
// 4. LibTV 密文凭据保存、只读连接检测（本地环回模拟服务）与清除，响应与磁盘零明文；
// 5. readonly 模式拦截画布绑定与派发写入；
// 6. 前端客户端 generation-extension-client.ts 全部 12 个导出函数与真实 HTTP 服务联调。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseMediaRecord } from "cranefilm/lib/media-records";

import { DREAMINA_BINDINGS_REL_PATH } from "../src/service/extensions/dreamina-bindings.js";
import { DREAMINA_CLI_PATH_ENV_VAR } from "../src/service/extensions/dreamina-cli-runner.js";
import { unregisterGenerationExtension } from "../src/service/extensions/generation-slot.js";
import { createRequestHandler, evaluateAccess, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import {
  bindDreaminaCanvas,
  clearLibTvCredentials,
  dispatchGenerationExtension,
  getDreaminaAuthStatus,
  getDreaminaCanvasState,
  getGenerationExtensionStatus,
  listGenerationExtensionModels,
  quoteGenerationExtension,
  saveLibTvCredentials,
  startDreaminaAuth,
  testLibTvConnectionApi,
  waitDreaminaAuth,
} from "../src/ui/lib/generation-extension-client.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];
const openedSessions: ProjectSession[] = [];
const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const TEST_SECRET_KEY = randomBytes(32);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`v6-m5-routes-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function startHttpServer(handler: RequestListener): Promise<{ base: string; port: number; close(): Promise<void> }> {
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
  return { base: `http://127.0.0.1:${port}`, port, close };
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

interface StubInvocation {
  argv: string[];
}

interface StubStateFile {
  authenticated: boolean;
  runBehavior: "ok" | "exit13";
  nextCanvasSeq: number;
  nextNodeSeq: number;
  creditTokenSecret: string;
  quoteCredits: number;
  quoteCeiling: number;
  pollCallsBySubmit: Record<string, number>;
  invocations: StubInvocation[];
}

async function createDreaminaStubCli(initial: Partial<StubStateFile> = {}): Promise<{
  stubPath: string;
  statePath: string;
  readState: () => Promise<StubStateFile>;
  updateState: (patch: Partial<StubStateFile>) => Promise<void>;
}> {
  const dir = await makeTempDir("avw-dreamina-route-stub-");
  const statePath = path.join(dir, "stub-state.json");
  const pngBytesBase64 = buildValidMockPngBuffer(16, 16, [40, 120, 220, 255]).toString("base64");
  const mp4BytesBase64 = buildValidMockMp4Buffer(5).toString("base64");

  const initialState: StubStateFile = {
    authenticated: false,
    runBehavior: "ok",
    nextCanvasSeq: 1,
    nextNodeSeq: 1,
    creditTokenSecret: "ctok_routes_secret_never_leak_554433",
    quoteCredits: 24,
    quoteCeiling: 30,
    pollCallsBySubmit: {},
    invocations: [],
    ...initial,
  };
  await writeFile(statePath, JSON.stringify(initialState, null, 2), "utf8");

  const stubScript = `
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const STATE_PATH = ${JSON.stringify(statePath)};
const PNG_BUF = Buffer.from(${JSON.stringify(pngBytesBase64)}, "base64");
const MP4_BUF = Buffer.from(${JSON.stringify(mp4BytesBase64)}, "base64");

const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
const argv = process.argv.slice(2);
state.invocations.push({ argv });
writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");

function flagValue(name) {
  const idx = argv.indexOf(name);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function emit(exitCode, payload) {
  process.stdout.write(JSON.stringify({ schemaVersion: "2", ...payload }) + "\\n");
  process.exit(exitCode);
}

const cmd = argv[0];
const sub = argv[1];

if (cmd === "version") {
  emit(0, { ok: true, data: { version: "1.5.4-stub" } });
}

if (cmd === "auth" && sub === "account") {
  if (!state.authenticated) {
    emit(11, { ok: false, error: { code: 40001, message: "Authentication required." } });
  }
  emit(0, {
    ok: true,
    data: { account: { accountId: "acc_987654321", displayName: "即梦路由导演号", membership: "pro", credits: 960 } },
  });
}

if (cmd === "auth" && sub === "login") {
  if (state.authenticated) {
    emit(0, { ok: true, data: { status: "reused" } });
  }
  emit(0, {
    ok: true,
    data: {
      status: "authorization_required",
      challenge: {
        deviceCode: "dc_route_stub_001",
        userCode: "ROUTE-2026",
        verificationUri: "https://jimeng.example.invalid/device",
        verificationUriComplete: "https://jimeng.example.invalid/device?code=ROUTE-2026",
        expiresInSeconds: 300,
      },
    },
  });
}

if (cmd === "auth" && sub === "wait") {
  const dc = flagValue("--device-code");
  if (dc !== "dc_route_stub_001") {
    emit(2, { ok: false, error: { code: 2, message: "Invalid device code." } });
  }
  state.authenticated = true;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { status: "logged_in", account: { displayName: "即梦路由导演号" } } });
}

if (!state.authenticated) {
  emit(11, { ok: false, error: { code: 40001, message: "Login required." } });
}

if (cmd === "canvas" && sub === "create") {
  const title = argv[2] || "未命名画布";
  const seq = state.nextCanvasSeq++;
  const projectId = "11111111-2222-4333-8444-" + String(seq).padStart(12, "0");
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, {
    ok: true,
    data: {
      project: {
        projectId,
        title,
        webUrl: "https://jimeng.jianying.com/ai-tool/canvas/" + projectId,
      },
    },
  });
}

if (cmd === "canvas" && sub === "ls") {
  emit(0, {
    ok: true,
    data: {
      items: [
        {
          projectId: "aaaaaaaa-bbbb-4ccc-8ddd-000000000009",
          title: "远端已有画布",
          webUrl: "https://jimeng.jianying.com/ai-tool/canvas/aaaaaaaa-bbbb-4ccc-8ddd-000000000009",
        },
      ],
    },
  });
}

if (cmd === "model" && sub === "ls") {
  const type = flagValue("--type") || "image";
  const items = type === "video"
    ? [{ canonicalModel: "seedance_2.5", displayName: "Seedance 2.5", modes: ["t2v", "first_last_frame", "m2v"], references: { max: 9 }, ratios: ["16:9", "9:16"], resolutions: ["720P", "1080P"], durations: [5, 10] }]
    : [{ canonicalModel: "seedream_5.5", displayName: "Seedream 5.5", modes: ["t2i", "i2i"], references: { max: 6 }, ratios: ["16:9", "1:1"], resolutions: ["2K", "4K"] }];
  emit(0, { ok: true, data: { items } });
}

if (cmd === "node" && sub === "create") {
  if (argv.includes("--run")) {
    emit(2, { ok: false, error: { code: 2, message: "Draft save must never pass --run" } });
  }
  const mediaType = argv[2];
  const seq = state.nextNodeSeq++;
  const nodeId = "node_" + mediaType + "_" + seq;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { node: { nodeId, mediaType } } });
}

if (cmd === "node" && sub === "quote") {
  const nodeId = flagValue("--node-id");
  emit(0, {
    ok: true,
    data: {
      nodeId,
      estimatedCredits: state.quoteCredits,
      minimumCreditCeiling: state.quoteCeiling,
      creditUnit: "积分",
      requiresConfirmation: true,
      warnings: ["测试桩报价（0 真实扣费）"],
    },
  });
}

if (cmd === "node" && sub === "confirm") {
  const ceiling = Number(flagValue("--credit-ceiling") || "0");
  if (ceiling < state.quoteCeiling) {
    emit(10, {
      ok: false,
      error: { code: 40018, message: "Ceiling lower than minimum required." },
      creditConfirmation: { reason: "ceiling_too_low", minimumCreditCeiling: state.quoteCeiling },
    });
  }
  emit(0, { ok: true, data: { creditToken: state.creditTokenSecret } });
}

if (cmd === "node" && sub === "run") {
  const submitId = flagValue("--submit-id");
  const nodeId = flagValue("--node-id");
  const creditToken = flagValue("--credit-token");
  if (state.runBehavior === "exit13") {
    emit(13, {
      ok: false,
      error: { code: 40013, message: "Blocked by safety policy." },
      diagnostics: [{ detail: "Prompt rejected by policy" }],
    });
  }
  if (creditToken !== state.creditTokenSecret) {
    emit(10, { ok: false, error: { code: 40018, message: "Missing or invalid credit token." } });
  }
  emit(0, {
    ok: true,
    data: {
      submission: { submitId, nodeId },
      items: [{ nodeId, submitId, state: "accepted" }],
    },
  });
}

if (cmd === "operation" && sub === "status") {
  const submitId = argv[2];
  const calls = (state.pollCallsBySubmit[submitId] || 0) + 1;
  state.pollCallsBySubmit[submitId] = calls;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  if (calls === 1) {
    emit(0, { ok: true, data: { state: "running", resources: [] } });
  }
  emit(0, {
    ok: true,
    data: {
      state: "succeeded",
      creditsAmount: state.quoteCredits,
      resources: [{ resourceId: "33333333-4444-4555-8666-000000000001", state: "succeeded" }],
    },
  });
}

if (cmd === "resource" && sub === "download") {
  const outFile = flagValue("--output");
  mkdirSync(path.dirname(outFile), { recursive: true });
  const buf = outFile.endsWith(".mp4") ? MP4_BUF : PNG_BUF;
  writeFileSync(outFile, buf);
  emit(0, { ok: true, data: { outputPath: outFile, sizeBytes: buf.length } });
}

emit(2, { ok: false, error: { code: 2, message: "Unsupported stub command: " + argv.join(" ") } });
`;

  const stubPath = path.join(dir, "dreamina-canvas-route-stub.mjs");
  await writeFile(stubPath, stubScript, "utf8");
  return {
    stubPath,
    statePath,
    readState: async () => JSON.parse(await readFile(statePath, "utf8")) as StubStateFile,
    updateState: async (patch) => {
      const current = JSON.parse(await readFile(statePath, "utf8")) as StubStateFile;
      await writeFile(statePath, JSON.stringify({ ...current, ...patch }, null, 2), "utf8");
    },
  };
}

interface TestServiceEnv {
  base: string;
  token: string;
  settingsDir: string;
  session: ProjectSession;
  request<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT",
    routePath: string,
    body?: unknown,
  ): Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code: string; message: string } }; rawText: string }>;
}

async function setupService(options: { env?: NodeJS.ProcessEnv } = {}): Promise<TestServiceEnv> {
  const settingsDir = await makeTempDir("avw-v6m5-routes-settings-");
  const env = options.env ?? {};
  const settings = createSettingsRuntime({
    directory: settingsDir,
    env,
    secretCodec: createAesGcmSecretCodec(TEST_SECRET_KEY),
  });
  const session = createProjectSession({
    env,
    settings,
    generationPollIntervalMs: 10,
  });
  openedSessions.push(session);

  const token = "token-v6-m5-routes";
  const config: AccessConfig = { token, allowedOrigins: [] };
  const handler = createRequestHandler(config, session);
  const { base } = await startHttpServer((req, res) => handler(req, res));

  return {
    base,
    token,
    settingsDir,
    session,
    async request<T = Record<string, unknown>>(method: "GET" | "POST" | "PUT", routePath: string, body?: unknown) {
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
    },
  };
}

describe("V6-M5 生成扩展 HTTP 路由集成验收", () => {
  it("默认关闭态检查、方法白名单校验与已下线旧路由拒访", async () => {
    const svc = await setupService();
    const config: AccessConfig = { token: svc.token, allowedOrigins: [] };

    // 所有新增路由均要求 Bearer 令牌且严格限制方法
    const expectedMethods: Array<[string, "GET" | "POST", "GET" | "POST"]> = [
      ["/api/extensions/generation/status", "GET", "POST"],
      ["/api/extensions/generation/models", "GET", "POST"],
      ["/api/extensions/generation/dreamina/auth", "GET", "POST"],
      ["/api/extensions/generation/dreamina/auth/start", "POST", "GET"],
      ["/api/extensions/generation/dreamina/auth/wait", "POST", "GET"],
      ["/api/extensions/generation/dreamina/canvas", "GET", "POST"],
      ["/api/extensions/generation/dreamina/canvas/bind", "POST", "GET"],
      ["/api/extensions/generation/libtv/credentials", "POST", "GET"],
      ["/api/extensions/generation/libtv/credentials/clear", "POST", "GET"],
      ["/api/extensions/generation/libtv/test-connection", "POST", "GET"],
      ["/api/extensions/generation/quote", "POST", "GET"],
      ["/api/extensions/generation/dispatch", "POST", "GET"],
    ];
    for (const [routePath, allowedMethod, forbiddenMethod] of expectedMethods) {
      expect(
        evaluateAccess({ method: allowedMethod, path: routePath, origin: null, authorization: `Bearer ${svc.token}` }, config),
      ).toEqual({ allowed: true });
      expect(
        evaluateAccess({ method: forbiddenMethod, path: routePath, origin: null, authorization: `Bearer ${svc.token}` }, config),
      ).toMatchObject({ allowed: false, status: 405 });
      expect(
        evaluateAccess({ method: allowedMethod, path: routePath, origin: null, authorization: null }, config),
      ).toMatchObject({ allowed: false, status: 401 });
    }

    // 严禁复活 V6-M1 已下线路由
    for (const [method, legacyPath] of [
      ["GET", "/api/settings/generation-platform"],
      ["POST", "/api/generate"],
    ] as const) {
      const res = await svc.request(method, legacyPath, method === "POST" ? {} : undefined);
      expect([404, 405]).toContain(res.status);
    }

    // 默认关闭态 → 外部创作模式
    const statusRes = await svc.request("GET", "/api/extensions/generation/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.ok).toBe(true);
    expect(statusRes.json.data).toMatchObject({
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
      dreaminaInstalled: false,
      dreaminaVersion: null,
      dreaminaLoggedIn: false,
      dreaminaAccountLabel: null,
      canvas: null,
    });

    const platRes = await svc.request("GET", "/api/generation/platform-status");
    expect(platRes.status).toBe(200);
    expect(platRes.json.data).toMatchObject({
      activePlatform: "mock",
      effectivePlatform: "mock",
      libtvReady: false,
      dreaminaReady: false,
      mounted: false,
      available: false,
      providerId: null,
    });

    const modelsRes = await svc.request("GET", "/api/extensions/generation/models?modality=image");
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.json.data).toMatchObject({
      mounted: false,
      providerId: null,
      modality: "image",
      items: [],
    });

    const quoteRes = await svc.request("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "测试未挂载报价",
    });
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.json.data).toMatchObject({
      mounted: false,
      supported: false,
      estimatedCredits: 0,
    });
  });

  it("即梦扩展全链路：PUT /api/settings → auth/start → auth/wait → canvas/bind → models → quote(0扣费) → 未授权拒绝 → 授权派发并归档入暗房", async () => {
    const projectRoot = await makeProjectFixture("dreamina-full");
    const stub = await createDreaminaStubCli({ authenticated: false });
    const svc = await setupService({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
    });

    // 打开项目并开启即梦扩展
    const openRes = await svc.request("POST", "/api/project/open", { path: projectRoot });
    expect(openRes.status).toBe(200);
    expect(openRes.json.ok).toBe(true);

    const saveRes = await svc.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });
    expect(saveRes.status).toBe(200);
    expect(saveRes.json.ok).toBe(true);

    // 1. 认证前状态检查（CLI 已安装，未登录）
    const authBefore = await svc.request("GET", "/api/extensions/generation/dreamina/auth");
    expect(authBefore.status).toBe(200);
    expect(authBefore.json.data).toMatchObject({
      installed: true,
      cliVersion: "1.5.4-stub",
      loggedIn: false,
      authRequired: true,
    });

    // 2. auth/start → auth/wait 完成授权
    const startRes = await svc.request<{
      status: string;
      deviceCode?: string;
      userCode?: string;
      verificationUriComplete?: string;
      expiresIn?: number;
    }>("POST", "/api/extensions/generation/dreamina/auth/start", {});
    expect(startRes.status).toBe(200);
    expect(startRes.json.data).toMatchObject({
      status: "authorization_required",
      deviceCode: "dc_route_stub_001",
      userCode: "ROUTE-2026",
      expiresIn: 300,
    });
    expect(startRes.json.data?.verificationUriComplete).toContain("ROUTE-2026");

    const waitRes = await svc.request("POST", "/api/extensions/generation/dreamina/auth/wait", {
      deviceCode: startRes.json.data!.deviceCode,
      timeoutSeconds: 15,
    });
    expect(waitRes.status).toBe(200);
    expect(waitRes.json.data).toMatchObject({
      status: "logged_in",
      accountLabel: "即梦路由导演号",
    });
    // 不回传 deviceCode
    expect(waitRes.rawText).not.toContain("dc_route_stub_001");

    const authAfter = await svc.request("GET", "/api/extensions/generation/dreamina/auth");
    expect(authAfter.status).toBe(200);
    expect(authAfter.json.data).toMatchObject({
      installed: true,
      loggedIn: true,
      accountLabel: "即梦路由导演号",
      accountIdMasked: "acc****321",
      membership: "pro",
      credits: 960,
    });
    expect(authAfter.rawText).not.toContain("acc_987654321");

    // 3. 查询画布 + 新建并绑定画布 + 校验签名 URL 拦截
    const canvasListRes = await svc.request<{ projectOpen: boolean; canvas: unknown; items: Array<{ projectId: string }> }>(
      "GET",
      "/api/extensions/generation/dreamina/canvas?includeList=1",
    );
    expect(canvasListRes.status).toBe(200);
    expect(canvasListRes.json.data?.projectOpen).toBe(true);
    expect(canvasListRes.json.data?.canvas).toBeNull();
    expect(canvasListRes.json.data?.items).toHaveLength(1);

    const createCanvasRes = await svc.request<{
      action: string;
      canvas: { projectId: string; title: string; webUrl: string | null };
    }>("POST", "/api/extensions/generation/dreamina/canvas/bind", {
      action: "create",
      title: "雨夜短片测试画布",
    });
    expect(createCanvasRes.status).toBe(200);
    expect(createCanvasRes.json.ok).toBe(true);
    expect(createCanvasRes.json.data?.action).toBe("create");
    const createdCanvasId = createCanvasRes.json.data!.canvas.projectId;
    expect(createdCanvasId).toBeTruthy();

    // 绑定带签名 token 的 URL 应被 400 拒绝
    const badBindRes = await svc.request("POST", "/api/extensions/generation/dreamina/canvas/bind", {
      action: "bind",
      projectId: "aaaaaaaa-bbbb-4ccc-8ddd-000000000009",
      title: "恶意链接",
      webUrl: "https://jimeng.jianying.com/canvas?token=should_reject",
    });
    expect(badBindRes.status).toBe(400);
    expect(badBindRes.json.ok).toBe(false);

    // 核验 .cranefilm/dreamina-bindings.json 已落盘且状态端点实时反映绑定画布与登录态
    expect(existsSync(path.join(projectRoot, DREAMINA_BINDINGS_REL_PATH))).toBe(true);
    const statusRes = await svc.request("GET", "/api/extensions/generation/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.data).toMatchObject({
      mounted: true,
      available: true,
      providerId: "dreamina",
      dreaminaInstalled: true,
      dreaminaVersion: "1.5.4-stub",
      dreaminaLoggedIn: true,
      dreaminaAccountLabel: "即梦路由导演号",
      canvas: {
        projectId: createdCanvasId,
        title: "雨夜短片测试画布",
      },
    });

    // 4. 模型列表查询 + 非法模态校验
    const imgModelsRes = await svc.request<{ mounted: boolean; items: Array<{ key: string; maxRefs: number }> }>(
      "GET",
      "/api/extensions/generation/models?modality=image",
    );
    expect(imgModelsRes.status).toBe(200);
    expect(imgModelsRes.json.data?.mounted).toBe(true);
    expect(imgModelsRes.json.data?.items[0]).toMatchObject({ key: "seedream_5.5", maxRefs: 6 });

    const vidModelsRes = await svc.request<{ items: Array<{ key: string; durations: number[] }> }>(
      "GET",
      "/api/extensions/generation/models?modality=video",
    );
    expect(vidModelsRes.status).toBe(200);
    expect(vidModelsRes.json.data?.items[0]).toMatchObject({ key: "seedance_2.5", durations: [5, 10] });

    const badModality = await svc.request("GET", "/api/extensions/generation/models?modality=audio");
    expect(badModality.status).toBe(400);

    // 5. 报价（严格 0 扣费）
    const quoteRes = await svc.request<{
      mounted: boolean;
      supported: boolean;
      quoteId?: string;
      estimatedCredits: number;
      minimumCreditCeiling: number;
      creditUnit: string;
      requiresConfirmation: boolean;
      draftNodeId: string;
      canvasId: string;
      canvasWebUrl: string | null;
      warnings: string[];
    }>("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜长街青石板反光，剑客驻足回望",
      modelKey: "seedream_5.5",
      aspect: "16:9",
      resolution: "2K",
    });
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.json.ok).toBe(true);
    const quote = quoteRes.json.data!;
    expect(quote).toMatchObject({
      mounted: true,
      supported: true,
      estimatedCredits: 24,
      minimumCreditCeiling: 30,
      creditUnit: "积分",
      requiresConfirmation: true,
      canvasId: createdCanvasId,
    });
    expect(quote.draftNodeId).toBeTruthy();
    expect(quote.quoteId).toBeTruthy();

    let stubState = await stub.readState();
    expect(stubState.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(0);
    expect(stubState.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "run")).toHaveLength(0);

    // 6. 未授权拒绝 dispatch（authorized=false / authorizedBy=""）与缺少积分上限/草稿节点拦截
    const unauthFalse = await svc.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜长街青石板反光",
      authorized: false,
      authorizedBy: "导演",
      approvedCreditCeiling: quote.minimumCreditCeiling,
      draftNodeId: quote.draftNodeId,
    });
    expect(unauthFalse.status).toBe(400);
    expect(unauthFalse.json).toMatchObject({ ok: false, error: { code: "generate-unauthorized" } });

    const unauthEmptyBy = await svc.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜长街青石板反光",
      authorized: true,
      authorizedBy: "   ",
      approvedCreditCeiling: quote.minimumCreditCeiling,
      draftNodeId: quote.draftNodeId,
    });
    expect(unauthEmptyBy.status).toBe(400);
    expect(unauthEmptyBy.json).toMatchObject({ ok: false, error: { code: "generate-unauthorized" } });

    const missingCeiling = await svc.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "雨夜长街青石板反光",
      authorized: true,
      authorizedBy: "导演",
    });
    expect(missingCeiling.status).toBe(400);
    expect(missingCeiling.json).toMatchObject({ ok: false, error: { code: "dreamina-credit-approval-required" } });

    // P1-1 回归：客户端伪造 requiresConfirmation: false 且不带 approvedCreditCeiling 必须被服务端明确拒绝且 nodeRun === 0
    const bypassNoNode = await svc.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "尝试绕过积分门禁",
      authorized: true,
      authorizedBy: "attacker",
      requiresConfirmation: false,
    });
    expect(bypassNoNode.status).toBe(400);
    expect(bypassNoNode.json).toMatchObject({ ok: false, error: { code: "dreamina-credit-approval-required" } });

    const bypassWithNode = await svc.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "尝试带 draftNodeId 但缺上限绕过",
      authorized: true,
      authorizedBy: "attacker",
      requiresConfirmation: false,
      draftNodeId: quote.draftNodeId,
    });
    expect(bypassWithNode.status).toBe(400);
    expect(bypassWithNode.json).toMatchObject({ ok: false, error: { code: "dreamina-credit-approval-required" } });

    stubState = await stub.readState();
    expect(stubState.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(0);
    expect(stubState.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "run")).toHaveLength(0);

    // 7. 创作者授权派发 → 后台完成轮询下载并原子归档入暗房选片队列
    const dispatchRes = await svc.request<{ accepted: boolean; taskId?: string; batchId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "雨夜长街青石板反光，剑客驻足回望",
        modelKey: "seedream_5.5",
        aspect: "16:9",
        resolution: "2K",
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: quote.minimumCreditCeiling,
        quoteId: quote.quoteId,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
        requiresConfirmation: quote.requiresConfirmation,
        estimatedCredits: quote.estimatedCredits,
      },
    );
    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.json.ok).toBe(true);
    expect(dispatchRes.json.data).toMatchObject({ accepted: true });
    expect(dispatchRes.json.data?.taskId).toBeTruthy();
    expect(dispatchRes.json.data?.batchId).toBeTruthy();

    await svc.session.tasks!.whenSettled();
    const task = svc.session.tasks!.getTask(dispatchRes.json.data!.taskId!);
    expect(task?.state).toBe("finished");
    expect(task?.lifecycleState).toBe("succeeded");
    expect(task?.result?.ok).toBe(true);

    // 验证零 creditToken 泄漏（HTTP 响应、tasks.jsonl、dreamina-bindings.json）
    stubState = await stub.readState();
    const tasksJsonl = await readFile(path.join(projectRoot, ".cranefilm", "tasks.jsonl"), "utf8");
    const bindingsRaw = await readFile(path.join(projectRoot, DREAMINA_BINDINGS_REL_PATH), "utf8");
    expect(dispatchRes.rawText).not.toContain(stubState.creditTokenSecret);
    expect(tasksJsonl).not.toContain(stubState.creditTokenSecret);
    expect(bindingsRaw).not.toContain(stubState.creditTokenSecret);

    // 验证产物已落盘并登记入暗房选片队列
    const mediaRecordRaw = await readFile(path.join(projectRoot, "素材记录", "镜头-001_关键帧-01.md"), "utf8");
    const parsedRecord = parseMediaRecord(mediaRecordRaw);
    expect(parsedRecord).toBeDefined();
    expect(parsedRecord!.candidates.length).toBeGreaterThanOrEqual(1);
    const latestFile = parsedRecord!.candidates[parsedRecord!.candidates.length - 1]!.fileName;

    const pickingRes = await svc.request<{
      items: Array<{ model?: string; candidates: Array<{ fileName: string; model?: string }> }>;
    }>(
      "GET",
      "/api/generation/picking-queue",
    );
    expect(pickingRes.status).toBe(200);
    const matchedEntry = pickingRes.json.data?.items.find((entry) =>
      entry.candidates.some((c) => c.fileName === latestFile),
    );
    expect(matchedEntry).toBeDefined();
    expect(matchedEntry?.model).toBe("seedream_5.5");
    expect(matchedEntry?.candidates.find((c) => c.fileName === latestFile)?.model).toBe("seedream_5.5");

    // P1-3 回归：即梦真实任务完成后，账本与 CSV 准确记录 platform="dreamina"、costKind="real"、realActualCreditsTotal > 0
    const ledgerRes = await svc.request<{
      costKind: string;
      realActualCreditsTotal?: number;
      summary: { realActualCreditsTotal?: number; actualCreditsTotal?: number };
      rows: Array<{ taskId: string; platform: string; costKind: string; actualCredits?: number; settlement: string }>;
    }>("GET", "/api/generation/ledger");
    expect(ledgerRes.status).toBe(200);
    expect(ledgerRes.json.data?.costKind).toBe("real");
    expect(ledgerRes.json.data?.realActualCreditsTotal).toBe(24);
    expect(ledgerRes.json.data?.summary.realActualCreditsTotal).toBe(24);
    const dreaminaRow = ledgerRes.json.data?.rows.find((r) => r.taskId === dispatchRes.json.data!.taskId);
    expect(dreaminaRow).toMatchObject({
      platform: "dreamina",
      costKind: "real",
      actualCredits: 24,
      settlement: "actual",
    });

    const csvRes = await svc.request<{ fileName: string; content: string }>("GET", "/api/generation/ledger/export");
    expect(csvRes.status).toBe(200);
    expect(csvRes.json.data?.fileName).toBe("生成成本账本-即梦.csv");
    expect(csvRes.json.data?.content).toContain("dreamina");
    expect(csvRes.json.data?.content).toContain("真实付费平台");
    expect(csvRes.json.data?.content).toContain('"24"');
    expect(csvRes.json.data?.content).not.toContain("本地模拟");
  });

  it("P1-2 & P1-3 回归：显式传入 LibTV 兼容模型键派发即梦成功，且失败即梦任务调用重试被安全拦截不降级 mock", async () => {
    const projectRoot = await makeProjectFixture("dreamina-compat-and-retry");
    const stub = await createDreaminaStubCli({ authenticated: true });
    const svc = await setupService({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
    });

    await svc.request("POST", "/api/project/open", { path: projectRoot });
    await svc.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    // 1. P1-2：显式传 LibTV 兼容模型键 lib-image-2.6-s 报价与派发，generation.ts 不应裁掉 approvedCreditCeiling/draftNodeId
    const compatQuote = await svc.request<{
      supported: boolean;
      quoteId?: string;
      estimatedCredits: number;
      minimumCreditCeiling: number;
      draftNodeId: string;
      canvasId: string;
    }>("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "使用 LibTV 兼容模型键派发即梦",
      modelKey: "lib-image-2.6-s",
      aspect: "16:9",
      resolution: "2K",
    });
    expect(compatQuote.status).toBe(200);
    expect(compatQuote.json.data?.supported).toBe(true);
    expect(compatQuote.json.data?.quoteId).toBeTruthy();

    const compatDispatch = await svc.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "使用 LibTV 兼容模型键派发即梦",
        modelKey: "lib-image-2.6-s",
        aspect: "16:9",
        resolution: "2K",
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: compatQuote.json.data!.minimumCreditCeiling,
        quoteId: compatQuote.json.data!.quoteId,
        draftNodeId: compatQuote.json.data!.draftNodeId,
        canvasId: compatQuote.json.data!.canvasId,
        estimatedCredits: compatQuote.json.data!.estimatedCredits,
      },
    );
    expect(compatDispatch.status).toBe(200);
    expect(compatDispatch.json.data?.accepted).toBe(true);
    await svc.session.tasks!.whenSettled();

    const compatTask = svc.session.tasks!.getTask(compatDispatch.json.data!.taskId!);
    expect(compatTask?.state).toBe("finished");
    expect(compatTask?.lifecycleState).toBe("succeeded");
    expect(compatTask?.result?.ok).toBe(true);
    expect(compatTask?.generation?.item.platform).toBe("dreamina");

    // 2. P1-3：失败即梦任务调用 retry-failed 必须被安全拦截，绝不降级为 mock 或静默重跑
    await stub.updateState({ runBehavior: "exit13" });
    const failQuote = await svc.request<{
      quoteId?: string;
      minimumCreditCeiling: number;
      draftNodeId: string;
      canvasId: string;
      estimatedCredits: number;
    }>("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-02",
      prompt: "触发即梦策略失败以便验证重试保护",
      modelKey: "seedream_5.5",
    });
    const failDispatch = await svc.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-02",
        prompt: "触发即梦策略失败以便验证重试保护",
        modelKey: "seedream_5.5",
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: failQuote.json.data!.minimumCreditCeiling,
        quoteId: failQuote.json.data!.quoteId,
        draftNodeId: failQuote.json.data!.draftNodeId,
        canvasId: failQuote.json.data!.canvasId,
        estimatedCredits: failQuote.json.data!.estimatedCredits,
      },
    );
    expect(failDispatch.status).toBe(200);
    expect(failDispatch.json.data?.accepted).toBe(true);
    await svc.session.tasks!.whenSettled();

    const failedTaskId = failDispatch.json.data!.taskId!;
    const failedTask = svc.session.tasks!.getTask(failedTaskId);
    expect(failedTask?.state).toBe("finished");
    expect(failedTask?.lifecycleState).toBe("failed");
    expect(failedTask?.result?.ok).toBe(false);

    const taskCountBeforeRetry = svc.session.tasks!.listTasks().length;
    const runCountBeforeRetry = (await stub.readState()).invocations.filter(
      (i) => i.argv[0] === "node" && i.argv[1] === "run",
    ).length;

    const retryRes = await svc.request("POST", `/api/tasks/${failedTaskId}/retry-failed`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.json).toMatchObject({
      ok: false,
      error: { code: "dreamina-retry-requires-requote" },
    });
    expect(svc.session.tasks!.listTasks()).toHaveLength(taskCountBeforeRetry);
    expect(
      (await stub.readState()).invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "run"),
    ).toHaveLength(runCountBeforeRetry);
  });

  it("切换 Mock 平台全流程报价、授权派发并落盘归档", async () => {
    const projectRoot = await makeProjectFixture("mock-flow");
    const svc = await setupService();

    const opened = await svc.request("POST", "/api/project/open", { path: projectRoot });
    expect(opened.json.ok).toBe(true);

    const enabledMock = await svc.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "mock" },
    });
    expect(enabledMock.status).toBe(200);

    const status = await svc.request("GET", "/api/extensions/generation/status");
    expect(status.json.data).toMatchObject({
      mounted: true,
      available: true,
      providerId: "mock",
      dreaminaInstalled: false,
      dreaminaLoggedIn: false,
    });

    const models = await svc.request<{ mounted: boolean; items: unknown[] }>(
      "GET",
      "/api/extensions/generation/models?modality=image",
    );
    expect(models.status).toBe(200);
    expect(models.json.data?.mounted).toBe(true);
    expect(models.json.data!.items.length).toBeGreaterThan(0);

    const quote = await svc.request("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "本地模拟测试关键帧",
    });
    expect(quote.status).toBe(200);
    expect(quote.json.data).toMatchObject({
      mounted: true,
      supported: true,
      estimatedCredits: 0,
    });

    const dispatch = await svc.request<{ accepted: boolean; taskId?: string }>(
      "POST",
      "/api/extensions/generation/dispatch",
      {
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "本地模拟测试关键帧",
        authorized: true,
        authorizedBy: "导演",
      },
    );
    expect(dispatch.status).toBe(200);
    expect(dispatch.json.data?.accepted).toBe(true);
    expect(dispatch.json.data?.taskId).toBeTruthy();

    await svc.session.tasks!.whenSettled();
    const task = svc.session.tasks!.getTask(dispatch.json.data!.taskId!);
    expect(task?.state).toBe("finished");
    expect(task?.lifecycleState).toBe("succeeded");
  });

  it("LibTV 凭据加密保存、只读测通与清除：响应体与磁盘设置均零明文", async () => {
    const secretToken = "ut_v6_m5_http_secret_token_991122";
    const secretKey = "sk_v6_m5_http_secret_key_887766";
    let receivedHeaderToken: string | undefined;

    // 启动纯本地环回模拟 LibTV 只读接口（零外网、零额度）
    const mockLibTv = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      receivedHeaderToken = typeof req.headers.token === "string" ? req.headers.token : undefined;
      res.setHeader("content-type", "application/json; charset=utf-8");
      if (url.pathname === "/api/www/account/list") {
        res.end(
          JSON.stringify({
            code: 0,
            data: { accounts: [{ accountId: 123456, accountName: "测试创作者", isActive: true }] },
          }),
        );
        return;
      }
      if (url.pathname === "/api/canvas/project/list") {
        res.end(
          JSON.stringify({
            code: 0,
            data: { projectMetaList: [{ projectId: "p-1" }, { projectId: "p-2" }] },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404, msg: "not found" }));
    });

    const svc = await setupService();

    // 启用 LibTV 并指向本地环回测试服务
    const saveSettings = await svc.request("PUT", "/api/settings", {
      generationExtension: {
        enabled: true,
        provider: "libtv",
        libtvAllowInsecureLocalHttp: true,
        libtvAccountBaseUrl: mockLibTv.base,
        libtvCanvasBaseUrl: mockLibTv.base,
      },
    });
    expect(saveSettings.status).toBe(200);
    expect(saveSettings.json.ok).toBe(true);

    // 1. 保存加密凭据，严禁响应回传明文
    const saveCred = await svc.request<{ configured: boolean; view: { generationExtension: { libtvCredentialsConfigured: boolean } } }>(
      "POST",
      "/api/extensions/generation/libtv/credentials",
      {
        usertoken: secretToken,
        activeAccountId: 123456,
        accessKey: "ak_demo_public",
        secretKey,
      },
    );
    expect(saveCred.status).toBe(200);
    expect(saveCred.json.ok).toBe(true);
    expect(saveCred.json.data?.configured).toBe(true);
    expect(saveCred.json.data?.view.generationExtension.libtvCredentialsConfigured).toBe(true);
    expect(saveCred.rawText).not.toContain(secretToken);
    expect(saveCred.rawText).not.toContain(secretKey);

    const diskSettings = await readFile(path.join(svc.settingsDir, SETTINGS_FILE_NAME), "utf8");
    expect(diskSettings).not.toContain(secretToken);
    expect(diskSettings).not.toContain(secretKey);

    // 2. 只读测通：使用已保存加密凭据连通本地环回模拟服务，返回脱敏结果
    const testConn = await svc.request<{
      ok: boolean;
      accountsCount: number;
      projectsCount: number;
      accountLabel?: string;
    }>("POST", "/api/extensions/generation/libtv/test-connection", {});
    expect(testConn.status).toBe(200);
    expect(testConn.json.ok).toBe(true);
    expect(testConn.json.data).toMatchObject({
      ok: true,
      accountsCount: 1,
      projectsCount: 2,
    });
    expect(receivedHeaderToken).toBe(secretToken);
    expect(testConn.rawText).not.toContain(secretToken);
    expect(testConn.rawText).not.toContain(secretKey);

    // 状态就绪
    const statusReady = await svc.request("GET", "/api/extensions/generation/status");
    expect(statusReady.json.data).toMatchObject({
      mounted: true,
      available: true,
      providerId: "libtv",
    });

    // 3. 清除凭据后立刻失效
    const clearCred = await svc.request<{ configured: boolean; view: { generationExtension: { libtvCredentialsConfigured: boolean } } }>(
      "POST",
      "/api/extensions/generation/libtv/credentials/clear",
      {},
    );
    expect(clearCred.status).toBe(200);
    expect(clearCred.json.data?.configured).toBe(false);
    expect(clearCred.json.data?.view.generationExtension.libtvCredentialsConfigured).toBe(false);

    const statusAfterClear = await svc.request("GET", "/api/extensions/generation/status");
    expect(statusAfterClear.json.data).toMatchObject({
      mounted: true,
      available: false,
      providerId: "libtv",
    });
  });

  it("readonly 只读保护模式拦截画布绑定与派发写入", async () => {
    const projectRoot = await makeProjectFixture("readonly-guard");
    const stub = await createDreaminaStubCli({ authenticated: true });
    const svc = await setupService({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
    });

    await svc.request("POST", "/api/project/open", { path: projectRoot });
    await svc.request("PUT", "/api/settings", {
      writeMode: "readonly",
      generationExtension: { enabled: true, provider: "mock" },
    });

    const bindBlocked = await svc.request("POST", "/api/extensions/generation/dreamina/canvas/bind", {
      action: "bind",
      projectId: "aaaaaaaa-bbbb-4ccc-8ddd-000000000009",
      title: "只读拦截测试",
    });
    expect(bindBlocked.status).toBe(200);
    expect(bindBlocked.json).toMatchObject({
      ok: false,
      error: { code: "write-mode-readonly" },
    });
    expect(existsSync(path.join(projectRoot, DREAMINA_BINDINGS_REL_PATH))).toBe(false);

    const dispatchBlocked = await svc.request("POST", "/api/extensions/generation/dispatch", {
      modality: "image",
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "只读模式不应生成",
      authorized: true,
      authorizedBy: "导演",
    });
    expect(dispatchBlocked.status).toBe(200);
    expect(dispatchBlocked.json).toMatchObject({
      ok: false,
      error: { code: "write-mode-readonly" },
    });
    expect(svc.session.tasks!.listTasks()).toHaveLength(0);
  });

  it("前端客户端 generation-extension-client.ts 全部导出函数端到端直连本地 HTTP 服务", async () => {
    const projectRoot = await makeProjectFixture("ui-client-wire");
    const stub = await createDreaminaStubCli({ authenticated: false });
    const svc = await setupService({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
    });

    await svc.request("POST", "/api/project/open", { path: projectRoot });
    await svc.request("PUT", "/api/settings", {
      generationExtension: { enabled: true, provider: "dreamina" },
    });

    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      desktop: {
        apiRequest: async (method: "GET" | "HEAD" | "POST" | "PUT", routePath: string, body?: unknown) => {
          const response = await fetch(`${svc.base}${routePath}`, {
            method,
            headers: {
              authorization: `Bearer ${svc.token}`,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
          return { status: response.status, body: (await response.json()) as unknown };
        },
      },
    };

    try {
      const authBefore = await getDreaminaAuthStatus();
      expect(authBefore.installed).toBe(true);
      expect(authBefore.loggedIn).toBe(false);

      const started = await startDreaminaAuth();
      expect(started.status).toBe("authorization_required");
      expect(started.deviceCode).toBeTruthy();

      const waited = await waitDreaminaAuth({ deviceCode: started.deviceCode!, timeoutSeconds: 10 });
      expect(waited.status).toBe("logged_in");

      const canvasBefore = await getDreaminaCanvasState({ includeList: true });
      expect(canvasBefore.projectOpen).toBe(true);
      expect(canvasBefore.items).toHaveLength(1);

      const bound = await bindDreaminaCanvas({
        action: "bind",
        projectId: canvasBefore.items![0]!.projectId,
        title: canvasBefore.items![0]!.title,
        webUrl: canvasBefore.items![0]!.webUrl,
      });
      expect(bound.action).toBe("bind");
      expect(bound.canvas.projectId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-000000000009");

      const status = await getGenerationExtensionStatus();
      expect(status.mounted).toBe(true);
      expect(status.dreaminaLoggedIn).toBe(true);
      expect(status.canvas?.projectId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-000000000009");

      const models = await listGenerationExtensionModels("image");
      expect(models.mounted).toBe(true);
      expect(models.items.some((m) => m.key === "seedream_5.5")).toBe(true);

      const quote = await quoteGenerationExtension({
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "客户端联调关键帧",
      });
      expect(quote.supported).toBe(true);
      expect(quote.draftNodeId).toBeTruthy();
      expect(quote.quoteId).toBeTruthy();

      const dispatch = await dispatchGenerationExtension({
        modality: "image",
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "客户端联调关键帧",
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: quote.minimumCreditCeiling,
        quoteId: quote.quoteId,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
        requiresConfirmation: quote.requiresConfirmation,
      });
      expect(dispatch.accepted).toBe(true);
      await svc.session.tasks!.whenSettled();

      // LibTV 客户端三方法联调（保存、测通校验缺失地址/拦截错误、清除）
      const savedCred = await saveLibTvCredentials({ usertoken: "ut_client_wire_token_1234" });
      expect(savedCred.configured).toBe(true);
      const testRes = await testLibTvConnectionApi({
        accountBaseUrl: "http://example.com",
        canvasBaseUrl: "https://api.liblib.tv",
      });
      expect(testRes.ok).toBe(false);
      expect(testRes.category).toBe("endpoint");
      const cleared = await clearLibTvCredentials();
      expect(cleared.configured).toBe(false);
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previousWindow;
      }
    }
  });
});
