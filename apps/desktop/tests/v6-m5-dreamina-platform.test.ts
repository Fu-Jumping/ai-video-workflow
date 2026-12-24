// V6-M5 即梦（Dreamina Canvas CLI）平台完整测试（零真实付费额度、纯本地 Node 桩脚本经 spawn 参数数组调用）：
// 覆盖：可执行路径解析、未登录(exit 11)→登录挑战→wait、项目画布绑定持久化 .cranefilm/dreamina-bindings.json、
// 绑定文件安全防泄露校验、参考图 SHA256 去重上传与 {{Image N}}/@名称 重写、
// t2i/i2i/t2v/first_last_frame/m2v 五种模式、先报价(0扣费)→取消(0扣费)→确认带 creditToken 运行且零泄漏、
// exit 10/13/20 错误语义、以及接通 ProjectSession + TaskManager 自动轮询下载并归档进暗房选片台。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parseMediaRecord } from "cranefilm/lib/media-records";

import {
  bindDreaminaCanvas,
  DREAMINA_BINDINGS_REL_PATH,
  readDreaminaBindings,
  sanitizeDreaminaBindingsForPersistence,
  writeDreaminaBindings,
} from "../src/service/extensions/dreamina-bindings.js";
import {
  createDreaminaCliRunner,
  DREAMINA_CLI_PATH_ENV_VAR,
  resolveDreaminaCliExecutable,
} from "../src/service/extensions/dreamina-cli-runner.js";
import {
  createDreaminaGenerationPlatform,
  rewritePromptReferencesForDreamina,
} from "../src/service/extensions/dreamina-platform.js";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import { GenerationPlatformHttpError } from "../src/service/tasks/platform-types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`v6-m5-dreamina-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

afterEach(async () => {
  // 清理单个用例可能打开的会话由用例内 finally 处理
});

afterAll(async () => {
  for (const fixture of fixtures.reverse()) fixture.cleanup();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface StubInvocation {
  argv: string[];
}

interface StubStateFile {
  authenticated: boolean;
  waitBehavior: "ok" | "timeout" | "expired";
  runBehavior: "ok" | "exit10" | "exit13" | "exit20";
  nextCanvasSeq: number;
  nextResourceSeq: number;
  nextNodeSeq: number;
  creditTokenSecret: string;
  quoteCredits: number;
  quoteCeiling: number;
  quoteRequiresConfirmation: boolean;
  pollCallsBySubmit: Record<string, number>;
  invocations: StubInvocation[];
}

/**
 * 在临时目录生成纯本地 Node 桩脚本模拟 dreamina-canvas v1.5.4（JSON schema v2 + 退出码 0/1/2/10/11/13/20），
 * 供 createDreaminaCliRunner 经真实 child_process.spawn(..., { shell: false }) 调用。
 */
async function createDreaminaStubCli(
  initial: Partial<StubStateFile> = {},
): Promise<{
  stubPath: string;
  statePath: string;
  readState: () => Promise<StubStateFile>;
  updateState: (patch: Partial<StubStateFile>) => Promise<void>;
}> {
  const dir = await makeTempDir("avw-dreamina-stub-");
  const statePath = path.join(dir, "stub-state.json");
  const pngBytesBase64 = buildValidMockPngBuffer(16, 16, [24, 144, 210, 255]).toString("base64");
  const mp4BytesBase64 = buildValidMockMp4Buffer(5).toString("base64");

  const initialState: StubStateFile = {
    authenticated: true,
    waitBehavior: "ok",
    runBehavior: "ok",
    nextCanvasSeq: 1,
    nextResourceSeq: 1,
    nextNodeSeq: 1,
    creditTokenSecret: "ctok_super_secret_do_not_leak_987654",
    quoteCredits: 24,
    quoteCeiling: 30,
    quoteRequiresConfirmation: true,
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

function allFlagValues(name) {
  const out = [];
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === name) out.push(argv[i + 1]);
  }
  return out;
}

function emit(exitCode, payload) {
  process.stdout.write(JSON.stringify({ schemaVersion: "2", ...payload }) + "\\n");
  process.exit(exitCode);
}

const cmd = argv[0];
const sub = argv[1];

if (cmd === "version") {
  emit(0, { ok: true, data: { version: "1.5.4-stub" }, meta: { requestId: "req-ver-1" } });
}

if (cmd === "auth" && sub === "account") {
  if (!state.authenticated) {
    emit(11, {
      ok: false,
      error: { code: 40001, message: "Authentication required.", reason: "not_logged_in" },
      meta: { requestId: "req-auth-11" },
    });
  }
  emit(0, {
    ok: true,
    data: { account: { accountId: "acc_001", displayName: "即梦导演测试号", membership: "pro", credits: 1280 } },
    meta: { requestId: "req-auth-ok" },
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
        deviceCode: "dc_stub_opaque_001",
        userCode: "AVW-8848",
        verificationUri: "https://jimeng.example.invalid/device",
        verificationUriComplete: "https://jimeng.example.invalid/device?code=AVW-8848",
        expiresInSeconds: 300,
      },
    },
  });
}

if (cmd === "auth" && sub === "wait") {
  const dc = flagValue("--device-code");
  if (dc !== "dc_stub_opaque_001") {
    emit(2, { ok: false, error: { code: 2, message: "Invalid device code." } });
  }
  if (state.waitBehavior === "timeout") {
    emit(20, { ok: false, error: { code: 40011, message: "Wait budget exhausted." } });
  }
  if (state.waitBehavior === "expired") {
    emit(1, { ok: false, error: { code: 40014, message: "Challenge expired." } });
  }
  state.authenticated = true;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { status: "logged_in", account: { displayName: "即梦导演测试号" } } });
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
          projectId: "11111111-2222-4333-8444-000000000001",
          title: "已有画布",
          webUrl: "https://jimeng.jianying.com/ai-tool/canvas/11111111-2222-4333-8444-000000000001",
        },
      ],
    },
  });
}

if (cmd === "model" && sub === "ls") {
  const type = flagValue("--type") || "image";
  const items = type === "video"
    ? [{ canonicalModel: "seedance_2.5", displayName: "Seedance 2.5", modes: ["t2v", "first_last_frame", "m2v"], references: { max: 9 }, ratios: ["16:9", "9:16"], resolutions: ["720P", "1080P"], durations: [5, 10] }]
    : [{ canonicalModel: "seedream_5.5", displayName: "Seedream 5.5", modes: ["t2i", "i2i"], references: { max: 6 }, ratios: ["16:9", "1:1", "3:4"], resolutions: ["2K", "4K"] }];
  emit(0, { ok: true, data: { items } });
}

if (cmd === "resource" && sub === "upload") {
  const filePath = flagValue("--file");
  if (!filePath) emit(2, { ok: false, error: { code: 2, message: "Missing --file" } });
  const seq = state.nextResourceSeq++;
  const resourceId = "22222222-3333-4444-8555-" + String(seq).padStart(12, "0");
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { resourceId, mediaType: filePath.endsWith(".mp4") ? "video" : "image" } });
}

if (cmd === "node" && sub === "create") {
  if (argv.includes("--run")) {
    emit(2, { ok: false, error: { code: 2, message: "Draft save must never pass --run" } });
  }
  const mediaType = argv[2];
  const mode = flagValue("--mode");
  const refs = allFlagValues("--ref");
  if (mode === "t2v" && refs.length > 0) {
    emit(2, { ok: false, error: { code: 2, message: "t2v does not accept --ref" } });
  }
  const seq = state.nextNodeSeq++;
  const nodeId = "node_" + mediaType + "_" + seq;
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  emit(0, { ok: true, data: { node: { nodeId, mediaType, mode: mode || "import" } } });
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
      requiresConfirmation: state.quoteRequiresConfirmation !== false,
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
  if (state.runBehavior === "exit10") {
    emit(10, {
      ok: false,
      error: { code: 40018, message: "This operation does not have the required approval." },
      creditConfirmation: { reason: "unconfirmed", minimumCreditCeiling: state.quoteCeiling + 20 },
      partialData: { items: [{ nodeId, submitId }] },
    });
  }
  if (state.runBehavior === "exit13") {
    emit(13, {
      ok: false,
      error: { code: 40013, message: "Blocked by safety policy." },
      diagnostics: [{ detail: "Prompt rejected by policy" }],
    });
  }
  if (state.runBehavior === "exit20") {
    emit(20, {
      ok: false,
      error: { code: 40012, message: "Submission outcome uncertain." },
      partialData: { items: [{ nodeId, submitId }] },
    });
  }
  const isFreeNoConfirm =
    state.quoteCredits === 0 && state.quoteCeiling === 0 && state.quoteRequiresConfirmation === false;
  if (!isFreeNoConfirm && creditToken !== state.creditTokenSecret) {
    emit(10, {
      ok: false,
      error: { code: 40018, message: "Missing or invalid credit token." },
      creditConfirmation: { reason: "unconfirmed", minimumCreditCeiling: state.quoteCeiling },
    });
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
  const resourceId = "33333333-4444-4555-8666-000000000001";
  emit(0, {
    ok: true,
    data: {
      state: "succeeded",
      creditsAmount: state.quoteCredits,
      resources: [{ resourceId, state: "succeeded" }],
    },
  });
}

if (cmd === "resource" && sub === "download") {
  const outFile = flagValue("--output");
  if (!outFile) emit(2, { ok: false, error: { code: 2, message: "Missing --output" } });
  mkdirSync(path.dirname(outFile), { recursive: true });
  const buf = outFile.endsWith(".mp4") ? MP4_BUF : PNG_BUF;
  writeFileSync(outFile, buf);
  emit(0, { ok: true, data: { outputPath: outFile, sizeBytes: buf.length } });
}

emit(2, { ok: false, error: { code: 2, message: "Unsupported stub command: " + argv.join(" ") } });
`;

  const stubPath = path.join(dir, "dreamina-canvas-stub.mjs");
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

describe("V6-M5 即梦 CLI 解析与绑定文件安全合同", () => {
  it("按 设置路径 → AVW_DREAMINA_CLI_PATH → PATH 顺序解析，并拦截非法控制字符与不存在路径", async () => {
    const stub = await createDreaminaStubCli();

    const bySettings = resolveDreaminaCliExecutable({
      configuredPath: stub.stubPath,
      env: { [DREAMINA_CLI_PATH_ENV_VAR]: "/nonexistent" },
    });
    expect(bySettings.ok).toBe(true);
    if (bySettings.ok) {
      expect(bySettings.source).toBe("settings");
      expect(bySettings.command).toBe(process.execPath);
      expect(bySettings.prefixArgs).toEqual([path.resolve(stub.stubPath)]);
    }

    const byEnv = resolveDreaminaCliExecutable({
      configuredPath: null,
      env: { [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
    });
    expect(byEnv.ok).toBe(true);
    if (byEnv.ok) {
      expect(byEnv.source).toBe("env");
    }

    const byPath = resolveDreaminaCliExecutable({ configuredPath: null, env: {} });
    expect(byPath).toMatchObject({ ok: true, source: "path", command: "dreamina-canvas" });

    expect(resolveDreaminaCliExecutable({ configuredPath: "bad\u0000cli", env: {} })).toMatchObject({
      ok: false,
      code: "dreamina-cli-path-invalid",
    });
    expect(resolveDreaminaCliExecutable({ configuredPath: path.join(path.dirname(stub.stubPath), "missing.exe"), env: {} })).toMatchObject({
      ok: false,
      code: "dreamina-cli-not-found",
    });
  });

  it(".cranefilm/dreamina-bindings.json 严格拒绝凭据/token/signedUrl 写入并在读取时剥离非法字段", async () => {
    const projectRoot = await makeProjectFixture("bindings-security");

    await expect(
      writeDreaminaBindings(projectRoot, {
        schemaVersion: 1,
        canvas: {
          canvasId: "11111111-2222-4333-8444-000000000001",
          title: "测试画布",
          webUrl: "https://jimeng.jianying.com/canvas?token=secret123",
          boundAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-17T00:00:00.000Z",
        },
        references: {},
        updatedAt: null,
      }),
    ).rejects.toThrow(/严禁持久化|安全拦截/u);

    expect(() =>
      sanitizeDreaminaBindingsForPersistence(
        {
          schemaVersion: 1,
          canvas: null,
          references: {},
          creditToken: "ctok_leaked",
        },
        { rejectForbidden: true },
      ),
    ).toThrow(/敏感字段/u);

    // 写入合法绑定并核验磁盘内容
    await bindDreaminaCanvas(projectRoot, {
      canvasId: "11111111-2222-4333-8444-000000000001",
      title: "雨夜短片画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/11111111-2222-4333-8444-000000000001",
    });
    const bindingFile = path.join(projectRoot, DREAMINA_BINDINGS_REL_PATH);
    expect(existsSync(bindingFile)).toBe(true);
    const loaded = await readDreaminaBindings(projectRoot);
    expect(loaded.canvas).toMatchObject({
      canvasId: "11111111-2222-4333-8444-000000000001",
      title: "雨夜短片画布",
      webUrl: "https://jimeng.jianying.com/ai-tool/canvas/11111111-2222-4333-8444-000000000001",
    });

    // 若人工篡改夹带 token 字段，读盘时自动剥离
    await writeFile(
      bindingFile,
      JSON.stringify({
        schemaVersion: 1,
        accessToken: "oauth-should-be-stripped",
        canvas: loaded.canvas,
        references: {},
        updatedAt: loaded.updatedAt,
      }),
      "utf8",
    );
    const sanitized = await readDreaminaBindings(projectRoot);
    expect(JSON.stringify(sanitized)).not.toContain("oauth-should-be-stripped");
  });
});

describe("V6-M5 即梦认证流、参考图去重、五模式参数、先报价后确认与零泄漏", () => {
  it("未登录(exit 11) → 浏览器登录挑战 → wait 成功后完成登录态切换（含 timeout/expired 语义）", async () => {
    const stub = await createDreaminaStubCli({ authenticated: false });
    const runner = createDreaminaCliRunner({ env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath } });
    const platform = createDreaminaGenerationPlatform({ runner });

    const before = await platform.getAuthStatus();
    expect(before.cliAvailable).toBe(true);
    expect(before.cliVersion).toBe("1.5.4-stub");
    expect(before.authenticated).toBe(false);
    expect(before.authRequired).toBe(true);

    const challenge = await platform.startLogin();
    expect(challenge.ok).toBe(true);
    expect(challenge.status).toBe("authorization_required");
    expect(challenge.deviceCode).toBe("dc_stub_opaque_001");
    expect(challenge.verificationUriComplete).toContain("AVW-8848");

    // 40011 单次等待超时保留原 deviceCode
    await stub.updateState({ waitBehavior: "timeout" });
    const waitTimeout = await platform.waitLogin({ deviceCode: challenge.deviceCode!, timeoutSeconds: 10 });
    expect(waitTimeout).toMatchObject({ ok: false, status: "timeout", code: "dreamina-auth-wait-timeout" });

    // 40014 挑战过期提示重新登录
    await stub.updateState({ waitBehavior: "expired" });
    const waitExpired = await platform.waitLogin({ deviceCode: challenge.deviceCode!, timeoutSeconds: 10 });
    expect(waitExpired).toMatchObject({ ok: false, status: "expired", code: "dreamina-auth-challenge-expired" });

    // 正常完成授权
    await stub.updateState({ waitBehavior: "ok" });
    const waitOk = await platform.waitLogin({ deviceCode: challenge.deviceCode!, timeoutSeconds: 10 });
    expect(waitOk).toMatchObject({ ok: true, status: "logged_in", accountLabel: "即梦导演测试号" });

    const after = await platform.getAuthStatus();
    expect(after).toMatchObject({
      cliAvailable: true,
      authenticated: true,
      authRequired: false,
      accountLabel: "即梦导演测试号",
      credits: 1280,
    });
  });

  it("画布绑定复用、参考图 SHA256 去重上传、提示词占位符重写、五模式参数与先报价后确认零泄漏", async () => {
    const projectRoot = await makeProjectFixture("full-flow");
    const stub = await createDreaminaStubCli({ authenticated: true });
    const runner = createDreaminaCliRunner({ env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath } });
    const platform = createDreaminaGenerationPlatform({ runner });

    // 准备 3 张本地参考图
    const refsDir = path.join(projectRoot, "assets", "library", "references");
    await mkdir(refsDir, { recursive: true });
    const ref1Buf = buildValidMockPngBuffer(8, 8, [200, 30, 30, 255]);
    const ref2Buf = buildValidMockPngBuffer(8, 8, [30, 200, 30, 255]);
    const ref3Buf = buildValidMockPngBuffer(8, 8, [30, 30, 200, 255]);
    const ref1Rel = "assets/library/references/ref1_林青三视图.png";
    const ref2Rel = "assets/library/references/ref2_雨夜长街场景图.png";
    const ref3Rel = "assets/library/references/ref3_青铜灯笼.png";
    await writeFile(path.join(projectRoot, ref1Rel), ref1Buf);
    await writeFile(path.join(projectRoot, ref2Rel), ref2Buf);
    await writeFile(path.join(projectRoot, ref3Rel), ref3Buf);
    const ref1Sha = createHash("sha256").update(ref1Buf).digest("hex");

    // 1. t2i 报价（0 扣费）：自动创建并绑定画布，纯保存草稿不带 --run
    const quoteT2i = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "林青",
      purpose: "三视图",
      prompt: "雨夜古风剑客正面侧面背面三视图",
      model: "seedream_5.5",
      aspect: "16:9",
      resolution: "2K",
    });
    expect(quoteT2i.ok).toBe(true);
    expect(quoteT2i.mode).toBe("t2i");
    expect(quoteT2i.estimatedCredits).toBe(24);
    expect(quoteT2i.minimumCreditCeiling).toBe(30);
    expect(quoteT2i.draftNodeId).toBe("node_image_1");
    expect(quoteT2i.canvasWebUrl).toContain(quoteT2i.canvasId);

    // 取消不运行：确认 0 次 node confirm / 0 次 node run
    let state = await stub.readState();
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(0);
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "run")).toHaveLength(0);

    // 2. 未授权直接 submit 必须被 402 硬门禁拦截（0 confirm / 0 run）
    await expect(
      platform.submit({
        projectRoot,
        category: "character",
        objectId: "林青",
        purpose: "三视图",
        prompt: "未确认积分直接跑",
      }),
    ).rejects.toThrow(GenerationPlatformHttpError);

    // 3. i2i 报价：上传 ref1 并缓存 SHA256，正文中的 {{Image 1}} 与 @林青三视图 自动重写为 {{node:...}}
    const quoteI2i = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "参考 {{Image 1}} 中的 [@林青三视图](ref:chr-01) 站在雨夜屋檐下",
      modeType: "i2i",
      aspect: "16:9",
      resolution: "2K",
      references: [{ path: ref1Rel, sha256: ref1Sha, label: "林青三视图" }],
    });
    expect(quoteI2i.ok).toBe(true);
    expect(quoteI2i.mode).toBe("i2i");
    expect(quoteI2i.canvasId).toBe(quoteT2i.canvasId); // 复用同一项目画布，不重复创建

    state = await stub.readState();
    expect(state.invocations.filter((i) => i.argv[0] === "canvas" && i.argv[1] === "create")).toHaveLength(1);
    expect(state.invocations.filter((i) => i.argv[0] === "resource" && i.argv[1] === "upload")).toHaveLength(1);
    const i2iCreate = state.invocations.find((i) => i.argv[0] === "node" && i.argv[1] === "create" && i.argv.includes("i2i"));
    expect(i2iCreate).toBeDefined();
    expect(i2iCreate!.argv).not.toContain("--run");
    const i2iPrompt = i2iCreate!.argv[i2iCreate!.argv.indexOf("--prompt") + 1]!;
    expect(i2iPrompt).not.toContain("{{Image 1}}");
    expect(i2iPrompt).not.toContain("(ref:chr-01)");
    expect(i2iPrompt).toMatch(/\{\{node:node_image_\d+\}\}/u);

    // 4. 再次引用同一张 ref1 做 first_last_frame（2 张图）：ref1 命中 SHA256 缓存只上传 ref2！
    const quoteFlf = await platform.quoteGeneration({
      projectRoot,
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      prompt: "从 {{Image 1}} 推镜过渡到 {{Image 2}}",
      modeType: "first_last_frame",
      duration: "5",
      resolution: "720P",
      references: [{ path: ref1Rel }, { path: ref2Rel }],
    });
    expect(quoteFlf.ok).toBe(true);
    expect(quoteFlf.mode).toBe("first_last_frame");
    state = await stub.readState();
    // 总共只上传了 ref1 + ref2 = 2 次（ref1 命中缓存 0 重复上传）
    expect(state.invocations.filter((i) => i.argv[0] === "resource" && i.argv[1] === "upload")).toHaveLength(2);

    // 5. t2v（0 参考图，不传 --ref）与 m2v（3 张图多模态全能参考）
    const quoteT2v = await platform.quoteGeneration({
      projectRoot,
      category: "video",
      objectId: "镜头-002",
      purpose: "视频",
      prompt: "纯文生视频：细雨飘落石板街",
      modeType: "t2v",
      duration: "5",
      aspect: "16:9",
      resolution: "720P",
    });
    expect(quoteT2v.ok).toBe(true);
    expect(quoteT2v.mode).toBe("t2v");

    const quoteM2v = await platform.quoteGeneration({
      projectRoot,
      category: "video",
      objectId: "镜头-003",
      purpose: "视频",
      prompt: "{{Image 1}} 在 {{Image 2}} 中手提 {{Image 3}} 缓缓前行",
      modeType: "m2v",
      duration: "8",
      aspect: "16:9",
      resolution: "720P",
      references: [{ path: ref1Rel }, { path: ref2Rel }, { path: ref3Rel }],
    });
    expect(quoteM2v.ok).toBe(true);
    expect(quoteM2v.mode).toBe("m2v");

    state = await stub.readState();
    const m2vCmd = state.invocations.find((i) => i.argv[0] === "node" && i.argv[1] === "create" && i.argv.includes("m2v"));
    expect(m2vCmd).toBeDefined();
    expect(m2vCmd!.argv.filter((a) => a === "--ref")).toHaveLength(3);
    expect(m2vCmd!.argv).toContain("8");

    // 6. 路径穿越参考图被拒绝
    const badRefQuote = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-02",
      prompt: "测试越界参考图",
      references: [{ path: "../outside.png" }],
    });
    expect(badRefQuote.ok).toBe(false);
    expect(badRefQuote.code).toBe("dreamina-reference-path-invalid");

    // 7. 确认积分上限后提交已报价草稿（携带服务端 quoteId 复用 draftNodeId、带 creditToken 运行，且任何持久化文件零泄漏）
    expect(quoteI2i.quoteId).toBeTruthy();
    const nodeCreateCountBeforeSubmit = state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "create").length;
    const submitted = await platform.submit({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "参考 {{Image 1}} 中的 [@林青三视图](ref:chr-01) 站在雨夜屋檐下",
      modeType: "i2i",
      aspect: "16:9",
      resolution: "2K",
      references: [{ path: ref1Rel, sha256: ref1Sha, label: "林青三视图" }],
      idempotencyKey: "idem-dreamina-confirm-001",
      extraParams: {
        approvedCreditCeiling: quoteI2i.minimumCreditCeiling,
        quoteId: quoteI2i.quoteId,
        draftNodeId: quoteI2i.draftNodeId,
        canvasId: quoteI2i.canvasId,
        canvasWebUrl: quoteI2i.canvasWebUrl,
        requiresConfirmation: true,
      },
    });
    expect(submitted.platform).toBe("dreamina");
    expect(submitted.nodeId).toBe(quoteI2i.draftNodeId);
    expect(submitted.status).toBe("queued");

    state = await stub.readState();
    // 确认未重复创建草稿节点
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "create")).toHaveLength(nodeCreateCountBeforeSubmit);
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(1);
    const runInvocation = state.invocations.find((i) => i.argv[0] === "node" && i.argv[1] === "run");
    expect(runInvocation).toBeDefined();
    expect(runInvocation!.argv).toContain("--credit-token");
    expect(runInvocation!.argv).toContain("--submit-id");

    // 校验 .cranefilm/dreamina-bindings.json 与提交快照零 creditToken 泄漏
    const bindingsRaw = await readFile(path.join(projectRoot, DREAMINA_BINDINGS_REL_PATH), "utf8");
    expect(bindingsRaw).not.toContain(state.creditTokenSecret);
    expect(JSON.stringify(submitted)).not.toContain(state.creditTokenSecret);

    // 8. 轮询直到完成并下载（首次 running，第二次 succeeded）
    const poll1 = await platform.poll(submitted.platformTaskId);
    expect(poll1.status).toBe("generating");
    const poll2 = await platform.poll(submitted.platformTaskId);
    expect(poll2.status).toBe("completed");
    expect(poll2.resourceId).toBe("33333333-4444-4555-8666-000000000001");
    expect(poll2.cdnUrl).toMatch(/^dreamina-resource:\/\//u);

    const artifact = await platform.download(submitted.platformTaskId);
    expect(artifact.extension).toBe(".png");
    expect(artifact.content.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 9. 退出码 10 / 13 / 20 语义映射核验（各自走先报价拿到独立服务端 quoteId，再提交运行）
    const quoteExit13 = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "林青",
      purpose: "策略拦截",
      prompt: "policy test",
    });
    expect(quoteExit13.ok).toBe(true);
    await stub.updateState({ runBehavior: "exit13" });
    await expect(
      platform.submit({
        projectRoot,
        category: "character",
        objectId: "林青",
        purpose: "策略拦截",
        prompt: "policy test",
        extraParams: {
          approvedCreditCeiling: 30,
          quoteId: quoteExit13.quoteId,
          draftNodeId: quoteExit13.draftNodeId,
          canvasId: quoteExit13.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-policy-denied", httpStatus: 422 });

    const quoteExit20 = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "林青",
      purpose: "未完成",
      prompt: "incomplete test",
    });
    expect(quoteExit20.ok).toBe(true);
    await stub.updateState({ runBehavior: "exit20" });
    await expect(
      platform.submit({
        projectRoot,
        category: "character",
        objectId: "林青",
        purpose: "未完成",
        prompt: "incomplete test",
        extraParams: {
          approvedCreditCeiling: 30,
          quoteId: quoteExit20.quoteId,
          draftNodeId: quoteExit20.draftNodeId,
          canvasId: quoteExit20.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "generation-submission-uncertain", uncertainSubmission: true });

    const quoteExit10 = await platform.quoteGeneration({
      projectRoot,
      category: "character",
      objectId: "林青",
      purpose: "积分不足",
      prompt: "ceiling test",
    });
    expect(quoteExit10.ok).toBe(true);
    await stub.updateState({ runBehavior: "exit10" });
    await expect(
      platform.submit({
        projectRoot,
        category: "character",
        objectId: "林青",
        purpose: "积分不足",
        prompt: "ceiling test",
        extraParams: {
          approvedCreditCeiling: 30,
          quoteId: quoteExit10.quoteId,
          draftNodeId: quoteExit10.draftNodeId,
          canvasId: quoteExit10.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-approval-required", httpStatus: 402 });
  });

  it("积分上限门禁防绕过：客户端传 requiresConfirmation=false / creditAuthorized=true 绝不可跳过确认，0 积分须显式传 0 且由服务端核验", async () => {
    const projectRoot = await makeProjectFixture("credit-gate-hardening");
    const stub = await createDreaminaStubCli({ authenticated: true, quoteCredits: 24, quoteCeiling: 30 });
    const runner = createDreaminaCliRunner({ env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath } });
    const platform = createDreaminaGenerationPlatform({ runner });

    const quote = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "测试积分上限防绕过门禁",
    });
    expect(quote.ok).toBe(true);

    // 1. 攻击者传 requiresConfirmation: false + creditAuthorized: true 且不带 approvedCreditCeiling → 必须 402 拒绝且 0 次 nodeRun
    await expect(
      platform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "攻击绕过测试（无 draftNodeId）",
        extraParams: {
          creditAuthorized: true,
          requiresConfirmation: false,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-approval-required", httpStatus: 402 });

    await expect(
      platform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "攻击绕过测试（带 draftNodeId 无上限）",
        extraParams: {
          creditAuthorized: true,
          requiresConfirmation: false,
          draftNodeId: quote.draftNodeId,
          canvasId: quote.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-approval-required", httpStatus: 402 });

    // 2. 伪造 approvedCreditCeiling: 0 + requiresConfirmation: false 针对收费节点 → 服务端核验报价后 402 拒绝且 0 次 nodeRun
    await expect(
      platform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "测试积分上限防绕过门禁",
        extraParams: {
          approvedCreditCeiling: 0,
          requiresConfirmation: false,
          quoteId: quote.quoteId,
          draftNodeId: quote.draftNodeId,
          canvasId: quote.canvasId,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-ceiling-exceeded", httpStatus: 402 });

    // 3. 未传 draftNodeId 且 approvedCreditCeiling 低于重报价上限 → 402 拒绝且 0 次 nodeRun
    await expect(
      platform.submit({
        projectRoot,
        category: "keyframe",
        objectId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "低于最新报价上限",
        extraParams: {
          approvedCreditCeiling: 10,
          requiresConfirmation: false,
        },
      }),
    ).rejects.toMatchObject({ code: "dreamina-credit-ceiling-exceeded", httpStatus: 402 });

    let state = await stub.readState();
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(0);
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "run")).toHaveLength(0);

    // 4. 传入合法 approvedCreditCeiling > 0 与匹配服务端报价单，即使客户端附带 requiresConfirmation: false 也必须走 nodeConfirm 拿 creditToken
    const paidSubmitted = await platform.submit({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      prompt: "测试积分上限防绕过门禁",
      idempotencyKey: "idem-must-confirm-001",
      extraParams: {
        approvedCreditCeiling: 30,
        requiresConfirmation: false,
        quoteId: quote.quoteId,
        draftNodeId: quote.draftNodeId,
        canvasId: quote.canvasId,
      },
    });
    expect(paidSubmitted.status).toBe("queued");
    state = await stub.readState();
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(1);
    const paidRun = state.invocations.find((i) => i.argv[0] === "node" && i.argv[1] === "run");
    expect(paidRun?.argv).toContain("--credit-token");

    // 5. 服务端真实报价为 0 积分且 requiresConfirmation === false 时，显式传 approvedCreditCeiling: 0 经服务端核验后允许无 token 调 nodeRun
    await stub.updateState({ quoteCredits: 0, quoteCeiling: 0, quoteRequiresConfirmation: false });
    const freeQuote = await platform.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "服务端真实零积分免确认任务",
    });
    expect(freeQuote.ok).toBe(true);
    expect(freeQuote.estimatedCredits).toBe(0);
    expect(freeQuote.requiresConfirmation).toBe(false);

    const confirmBeforeFree = (await stub.readState()).invocations.filter(
      (i) => i.argv[0] === "node" && i.argv[1] === "confirm",
    ).length;
    const freeSubmitted = await platform.submit({
      projectRoot,
      category: "keyframe",
      objectId: "镜头-002",
      purpose: "关键帧-01",
      prompt: "服务端真实零积分免确认任务",
      idempotencyKey: "idem-free-verified-001",
      extraParams: {
        approvedCreditCeiling: 0,
        quoteId: freeQuote.quoteId,
        draftNodeId: freeQuote.draftNodeId,
        canvasId: freeQuote.canvasId,
      },
    });
    expect(freeSubmitted.status).toBe("queued");
    state = await stub.readState();
    expect(state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "confirm")).toHaveLength(confirmBeforeFree);
    const runs = state.invocations.filter((i) => i.argv[0] === "node" && i.argv[1] === "run");
    expect(runs).toHaveLength(2);
    expect(runs[1]!.argv).not.toContain("--credit-token");
  });

  it("rewritePromptReferencesForDreamina 正确处理混合占位符与多个 @别名", () => {
    const rewritten = rewritePromptReferencesForDreamina(
      "让 {{Image 1}} 中的 [@林青三视图](ref:chr-01) 走在 @雨夜长街 上，手持 {{Mixed 2}}",
      [
        { index: 1, relativePath: "assets/library/references/chr_林青三视图.png", nodeId: "node_a", resourceId: "res_a", label: "林青三视图" },
        { index: 2, relativePath: "assets/library/references/scn_雨夜长街.png", nodeId: "node_b", resourceId: "res_b", label: "雨夜长街" },
      ],
    );
    expect(rewritten).toBe("让 {{node:node_a}} 中的 {{node:node_a}} 走在 {{node:node_b}} 上，手持 {{node:node_b}}");
  });

  it("经 ProjectSession + ExtensionRegistry + TaskManager 全链路报价、授权派发、下载归档进暗房选片台", async () => {
    const projectRoot = await makeProjectFixture("session-e2e");
    const settingsDir = await makeTempDir("avw-dreamina-settings-");
    const stub = await createDreaminaStubCli({ authenticated: true });

    const settings = createSettingsRuntime({
      directory: settingsDir,
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
    });
    const session = createProjectSession({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: stub.stubPath },
      settings,
      generationPollIntervalMs: 10,
    });

    try {
      // 默认关闭态 → 外部创作模式
      const disabledStatus = await session.generationExtension.provider.getPlatformStatus();
      expect(disabledStatus).toMatchObject({ mounted: false, available: false, providerId: null, displayName: "外部创作模式" });

      // 打开项目并开启即梦扩展（免重启实时生效）
      const opened = await session.openProject(projectRoot);
      expect(opened.ok).toBe(true);

      const saved = await settings.save({
        generationExtension: { enabled: true, provider: "dreamina" },
      });
      expect(saved.ok).toBe(true);

      const enabledStatus = await session.generationExtension.provider.getPlatformStatus();
      expect(enabledStatus).toMatchObject({
        mounted: true,
        available: true,
        providerId: "dreamina",
        displayName: "即梦（Dreamina）",
        cliVersion: "1.5.4-stub",
      });
      expect(session.tasks!.getExtensionPlatformStatus()).toMatchObject({
        extensionEnabled: true,
        activePlatform: "dreamina",
        effectivePlatform: "dreamina",
        dreaminaReady: true,
      });

      // Step 4 关键帧报价（0 扣费）
      const estimate = await session.generationExtension.provider.estimateBeforeAuthorize({
        projectRoot,
        modality: "image",
        category: "keyframe",
        targetId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "雨夜长街青石板反光，剑客驻足回望",
        aspect: "16:9",
        resolution: "2K",
      });
      expect(estimate.mounted).toBe(true);
      expect(estimate.supported).toBe(true);
      expect(estimate.estimatedCredits).toBe(24);
      expect(estimate.minimumCreditCeiling).toBe(30);
      expect(estimate.draftNodeId).toBeTruthy();
      expect(estimate.canvasId).toBeTruthy();

      // 创作者确认后派发生成任务（携带服务端签发的 quoteId）
      const estimateQuoteId = (estimate as { quoteId?: string }).quoteId;
      expect(estimateQuoteId).toBeTruthy();
      const receipt = await session.generationExtension.provider.dispatchGeneration({
        projectRoot,
        modality: "image",
        category: "keyframe",
        targetId: "镜头-001",
        purpose: "关键帧-01",
        prompt: "雨夜长街青石板反光，剑客驻足回望",
        aspect: "16:9",
        resolution: "2K",
        authorized: true,
        authorizedBy: "导演",
        approvedCreditCeiling: estimate.minimumCreditCeiling,
        draftNodeId: estimate.draftNodeId,
        canvasId: estimate.canvasId,
        requiresConfirmation: estimate.requiresConfirmation,
        params: { quoteId: estimateQuoteId },
      });
      expect(receipt.accepted).toBe(true);
      expect(receipt.taskId).toBeTruthy();

      await session.tasks!.whenSettled();
      const finishedTask = session.tasks!.getTask(receipt.taskId!);
      expect(finishedTask?.state).toBe("finished");
      expect(finishedTask?.lifecycleState).toBe("succeeded");
      expect(finishedTask?.result?.ok).toBe(true);

      // 核对任务日志零 creditToken 泄漏
      const tasksJsonl = await readFile(path.join(projectRoot, ".cranefilm", "tasks.jsonl"), "utf8");
      const stubState = await stub.readState();
      expect(tasksJsonl).not.toContain(stubState.creditTokenSecret);
      expect(redactSecrets(stubState.creditTokenSecret)).toBe(stubState.creditTokenSecret); // 租约已正常释放

      // 核对已原子落盘并登记到 素材记录/，暗房选片台立即可见
      const mediaRecordRaw = await readFile(path.join(projectRoot, "素材记录", "镜头-001_关键帧-01.md"), "utf8");
      const parsedRecord = parseMediaRecord(mediaRecordRaw);
      expect(parsedRecord).toBeDefined();
      expect(parsedRecord!.candidates.length).toBeGreaterThanOrEqual(1);
      const latestCandidate = parsedRecord!.candidates[parsedRecord!.candidates.length - 1]!;
      expect(latestCandidate.downloadStatus).toBe("downloaded");
      expect(latestCandidate.reviewStatus).toBe("unreviewed");

      const shotId = opened.ok ? (opened.data.scenes[0]?.groups[0]?.shots[0]?.shotId ?? "shot-001") : "shot-001";
      const assets = await session.mediaAssets(shotId);
      expect(assets.ok).toBe(true);
      if (assets.ok) {
        expect(assets.data.assets.some((item) => item.fileName === latestCandidate.fileName)).toBe(true);
      }
    } finally {
      await session.close();
    }
  });
});
