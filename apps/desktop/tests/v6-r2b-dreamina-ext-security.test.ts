// Batch 2 Line 2B 安全与并发回归测试（零真实额度、零真实外部请求）：
// 覆盖 F-P1-24 / F-P1-25 / F-P1-26 / F-P1-34 / F-P1-43 / F-P1-46 / F-P1-52。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type RequestListener, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  CorruptDreaminaBindingsError,
  DREAMINA_BINDINGS_REL_PATH,
  bindDreaminaCanvas,
  dreaminaBindingsPath,
  readDreaminaBindings,
  upsertDreaminaReference,
} from "../src/service/extensions/dreamina-bindings.js";
import {
  DREAMINA_CLI_PATH_ENV_VAR,
  buildSafeChildEnv,
  createDreaminaCliRunner,
} from "../src/service/extensions/dreamina-cli-runner.js";
import { createDreaminaGenerationPlatform } from "../src/service/extensions/dreamina-platform.js";
import { unregisterGenerationExtension } from "../src/service/extensions/generation-slot.js";
import { defaultFfmpegExecutor } from "../src/service/export/ffmpeg-runner.js";
import {
  acquireTemporaryRedactedSecret,
  redactSecrets,
} from "../src/service/log/secret-redactor.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import {
  CorruptReferencesIndexError,
  importReferenceAsset,
  listReferences,
  readReferencesIndex,
} from "../src/service/references/library.js";
import {
  SafeMediaRefError,
  assertSafeProjectMediaReference,
} from "../src/service/references/safe-media-ref.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import { verifyReferences } from "../src/service/tasks/batch-authorization.js";
import { createLibTvGenerationPlatform } from "../src/service/tasks/libtv-platform.js";
import { buildValidMockMp4Buffer, buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const runningServers: Array<{ server: Server; close(): Promise<void> }> = [];
const openedSessions: ProjectSession[] = [];
const TEST_SECRET_KEY = randomBytes(32);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`v6-r2b-${name}`);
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
  for (const srv of runningServers.splice(0).reverse()) {
    await srv.close();
  }
  for (const fixture of fixtures.splice(0).reverse()) {
    fixture.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createNodeStubScript(dir: string, name: string, jsBody: string): string {
  const jsPath = path.join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, "utf8");
  return jsPath;
}

async function setupHttpService(options: { env?: NodeJS.ProcessEnv } = {}) {
  const settingsDir = await makeTempDir("avw-r2b-settings-");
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
  const token = "r2b-test-bearer-token";
  const access: AccessConfig = { token, allowedOrigins: [] };
  const handler = createRequestHandler(access, session);
  const srv = await startHttpServer((req, res) => handler(req, res));
  return {
    base: srv.base,
    token,
    session,
    async request(method: "GET" | "POST" | "PUT", routePath: string, body?: unknown) {
      const response = await fetch(`${srv.base}${routePath}`, {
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
        json: JSON.parse(rawText) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } },
        rawText,
      };
    },
  };
}

describe("Batch 2 Line 2B 安全与并发回归", () => {
  it("F-P1-24: Dreamina CLI 与 FFmpeg 执行器在 abort 后走进程树强杀且不挂起", async () => {
    const binDir = await makeTempDir("avw-r2b-abort-");
    const sleeperCode = `
process.on("SIGTERM", () => { /* 故意忽略 SIGTERM 以验证进程树强杀 */ });
setInterval(() => {}, 1000);
`;
    const dreaminaSleeperStub = createNodeStubScript(binDir, "dreamina-sleeper", sleeperCode);

    const runner = createDreaminaCliRunner({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: dreaminaSleeperStub },
      killGraceMs: 120,
    });
    vi.spyOn(Date, "now");
    const cliAbort = new AbortController();
    setTimeout(() => cliAbort.abort(), 80);
    const cliStart = Date.now();
    const cliRes = await runner.canvasCreate({
      title: "abort-test",
      signal: cliAbort.signal,
    });
    const cliElapsed = Date.now() - cliStart;
    expect(cliRes.ok).toBe(false);
    expect(cliRes.errorCode).toBe("dreamina-aborted");
    expect(cliElapsed).toBeLessThan(4000);

    // FFmpeg executor pre-abort + live abort
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await defaultFfmpegExecutor(process.execPath, [dreaminaSleeperStub], {
      signal: preAborted.signal,
    });
    expect(preRes.ok).toBe(false);

    const liveAbort = new AbortController();
    setTimeout(() => liveAbort.abort(), 80);
    const ffStart = Date.now();
    const ffRes = await defaultFfmpegExecutor(process.execPath, [dreaminaSleeperStub], {
      signal: liveAbort.signal,
    });
    expect(ffRes.ok).toBe(false);
    expect(Date.now() - ffStart).toBeLessThan(5000);
  }, 15_000);

  it("F-P1-24 & F-P1-46: /dreamina/auth/wait 支持连接断开中止与 /auth/cancel；/quote 禁 readonly；禁用扩展拒绝 /dreamina/*", async () => {
    const projectRoot = await makeProjectFixture("routes");
    const binDir = await makeTempDir("avw-r2b-cli-");
    const cliStub = createNodeStubScript(
      binDir,
      "dreamina-wait-stub",
      `
const args = process.argv.slice(2);
const cmd = args.slice(0, 2).join(" ");
if (cmd === "auth status") {
  console.log(JSON.stringify({ ok: true, data: { authenticated: false } }));
  process.exit(0);
}
if (cmd === "auth wait") {
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ ok: true, data: {} }));
  process.exit(0);
}
`,
    );

    const svc = await setupHttpService({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: cliStub },
    });
    const openRes = await svc.request("POST", "/api/project/open", { path: projectRoot });
    expect(openRes.status).toBe(200);

    // 1) 未启用生成扩展时，所有 /api/extensions/generation/dreamina/* 返回 403
    await svc.request("PUT", "/api/settings", {
      generationExtension: { enabled: false, provider: "dreamina" },
    });
    for (const [method, endpoint, body] of [
      ["GET", "/api/extensions/generation/dreamina/auth", undefined],
      ["POST", "/api/extensions/generation/dreamina/auth/start", {}],
      ["POST", "/api/extensions/generation/dreamina/auth/wait", { deviceCode: "dc-1" }],
      ["POST", "/api/extensions/generation/dreamina/auth/cancel", { deviceCode: "dc-1" }],
      ["GET", "/api/extensions/generation/dreamina/canvas", undefined],
      ["POST", "/api/extensions/generation/dreamina/canvas/bind", { action: "create", title: "x" }],
    ] as const) {
      const res = await svc.request(method, endpoint, body);
      expect(res.status).toBe(403);
      expect(res.json.ok).toBe(false);
      expect(res.json.error?.code).toBe("generation-extension-disabled");
    }

    // 2) readonly 模式下 POST /api/extensions/generation/quote 被拦截
    await svc.request("PUT", "/api/settings", {
      writeMode: "readonly",
      generationExtension: { enabled: true, provider: "mock" },
    });
    const readonlyQuote = await svc.request("POST", "/api/extensions/generation/quote", {
      modality: "image",
      category: "keyframe",
      objectId: "shot-001",
      purpose: "首帧",
      prompt: "test prompt",
    });
    expect(readonlyQuote.json.ok).toBe(false);
    expect(readonlyQuote.json.error?.code).toBe("write-mode-readonly");

    // 3) /dreamina/auth/wait 可被 /dreamina/auth/cancel 主动取消，也可随客户端断连中止
    const switchToDirect = await svc.request("PUT", "/api/settings", {
      writeMode: "direct",
      generationExtension: { enabled: true, provider: "dreamina" },
    });
    expect(switchToDirect.status).toBe(200);
    const waitPromise = svc.request("POST", "/api/extensions/generation/dreamina/auth/wait", {
      deviceCode: "dc-cancel-01",
    });
    await new Promise((r) => setTimeout(r, 150));
    const cancelRes = await svc.request("POST", "/api/extensions/generation/dreamina/auth/cancel", {
      deviceCode: "dc-cancel-01",
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.json.ok).toBe(true);
    expect(cancelRes.json.data?.cancelled).toBe(1);

    const waitedRes = await waitPromise;
    expect(waitedRes.json.ok).toBe(true);
    expect(waitedRes.json.data?.status).toBe("failed");
    expect(waitedRes.json.data?.code).toBe("dreamina-aborted");

    // 客户端主动断开连接，服务端应在 4s 内收敛（不泄漏挂起请求）
    const disconnectAborted = await new Promise<boolean>((resolve) => {
      const req = httpRequest(
        `${svc.base}/api/extensions/generation/dreamina/auth/wait`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${svc.token}`,
            "Content-Type": "application/json",
          },
        },
        () => resolve(false),
      );
      req.on("error", () => resolve(true));
      req.write(JSON.stringify({ deviceCode: "dc-disconnect-01" }));
      req.end();
      setTimeout(() => {
        req.destroy();
      }, 120);
    });
    expect(disconnectAborted).toBe(true);
    // 断开后再次 cancel 应返回 0（因为连接关闭钩子已清理并触发中止）
    await new Promise((r) => setTimeout(r, 250));
    const afterDisconnectCancel = await svc.request("POST", "/api/extensions/generation/dreamina/auth/cancel", {
      deviceCode: "dc-disconnect-01",
    });
    expect(afterDisconnectCancel.json.data?.cancelled).toBe(0);
  }, 20_000);

  it("F-P1-25: 环境白名单隔离 AVW_DESKTOP_TOKEN、脱敏固定签名正则、信封租约与位置参数防注入", async () => {
    // 1) buildSafeChildEnv 不透传 AVW_DESKTOP_TOKEN 或未知敏感变量
    const safeEnv = buildSafeChildEnv({
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      AVW_DESKTOP_TOKEN: "super-secret-desktop-token",
      AWS_SECRET_ACCESS_KEY: "aws-secret-key",
      AVW_DREAMINA_CLI_PATH: "/stub/dreamina",
    });
    expect(safeEnv.AVW_DESKTOP_TOKEN).toBeUndefined();
    expect(safeEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(safeEnv.AVW_DREAMINA_CLI_PATH).toBeUndefined();
    expect(safeEnv.PATH).toBe("/usr/bin");
    expect(safeEnv.SystemRoot).toBe("C:\\Windows");

    // 2) 子进程实测：Dreamina CLI 与 FFmpeg 均收不到 AVW_DESKTOP_TOKEN
    const binDir = await makeTempDir("avw-r2b-env-");
    const outFile = path.join(binDir, "env-dump.json");
    const envSpyCode = `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  hasToken: "AVW_DESKTOP_TOKEN" in process.env,
  hasAws: "AWS_SECRET_ACCESS_KEY" in process.env,
}), "utf8");
console.log(JSON.stringify({ ok: true, data: { cliVersion: "1.0.0" } }));
`;
    const envSpyNodeStub = createNodeStubScript(binDir, "env-spy-node", envSpyCode);
    const oldToken = process.env.AVW_DESKTOP_TOKEN;
    const oldAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AVW_DESKTOP_TOKEN = "do-not-leak-desktop-token";
    process.env.AWS_SECRET_ACCESS_KEY = "do-not-leak-aws";
    try {
      const runner = createDreaminaCliRunner({
        env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: envSpyNodeStub },
      });
      await runner.version();
      const dump1 = JSON.parse(readFileSync(outFile, "utf8")) as { hasToken: boolean; hasAws: boolean };
      expect(dump1.hasToken).toBe(false);
      expect(dump1.hasAws).toBe(false);

      await defaultFfmpegExecutor(process.execPath, [envSpyNodeStub], {});
      const dump2 = JSON.parse(readFileSync(outFile, "utf8")) as { hasToken: boolean; hasAws: boolean };
      expect(dump2.hasToken).toBe(false);
      expect(dump2.hasAws).toBe(false);
    } finally {
      if (oldToken === undefined) delete process.env.AVW_DESKTOP_TOKEN;
      else process.env.AVW_DESKTOP_TOKEN = oldToken;
      if (oldAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = oldAws;
    }

    // 3) secret-redactor 固定签名正则（无需提前注册）
    const sampleSk = ["sk-proj", "abc1234567890XYZ987654"].join("-");
    const sampleGoogle = ["AIzaSyD", "1234567890abcdefGHIJ"].join("-");
    const sampleGh = ["ghp", "1234567890abcdefghijklmnopqrstuv"].join("_");
    const sampleBearer = `Bearer ${["eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("")}`;
    const sampleUrl = "https://alice:hunter2@api.example.invalid/v1?token=my_secret_token_99";
    const redacted = redactSecrets(
      `${sampleSk} ${sampleGoogle} ${sampleGh} ${sampleBearer} ${sampleUrl}`,
    );
    expect(redacted).not.toContain(sampleSk);
    expect(redacted).not.toContain(sampleGoogle);
    expect(redacted).not.toContain(sampleGh);
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("my_secret_token_99");

    // 4) envelope 中的 creditToken 在 runRaw 解析期立即登记脱敏租约，stderr / errorMessage / diagnostics 中不泄漏
    const leakEnvelopeStub = createNodeStubScript(
      binDir,
      "leak-envelope",
      `
const tok = "ctok_inline_leak_secret_889900";
console.log(JSON.stringify({
  ok: false,
  error: { code: "confirm_failed", message: "failed with " + tok },
  diagnostics: [{ detail: "diag with " + tok, suggestion: "retry without " + tok }],
  data: { creditToken: tok }
}));
console.error("stderr echoed " + tok);
process.exit(1);
`,
    );
    const runner2 = createDreaminaCliRunner({
      env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: leakEnvelopeStub },
    });
    const confirmFail = await runner2.nodeConfirm({
      projectId: "proj-1",
      nodeId: "node-1",
      creditCeiling: 5,
    });
    expect(confirmFail.ok).toBe(false);
    expect(confirmFail.errorMessage ?? "").not.toContain("ctok_inline_leak_secret_889900");
    expect(confirmFail.errorMessage ?? "").toContain("[凭据已隐藏]");
    expect(JSON.stringify(confirmFail.diagnostics)).not.toContain("ctok_inline_leak_secret_889900");

    // 临时租约函数释放后恢复
    const lease = acquireTemporaryRedactedSecret("ctok_lease_only_12345678");
    expect(redactSecrets("x=ctok_lease_only_12345678")).not.toContain("ctok_lease_only_12345678");
    lease();
    expect(redactSecrets("x=ctok_lease_only_12345678")).toContain("ctok_lease_only_12345678");

    // 5) 拒绝以 '-' 开头的位置参数，防止选项注入
    expect(() => runner2.canvasCreate({ title: "--output=evil" })).toThrow(/不能以 '-' 开头/u);
    expect(() => runner2.modelList({ type: "image", query: "-exec" })).toThrow(/不能以 '-' 开头/u);
  });

  it("F-P1-26: dreamina-bindings.json 与 references.json 损坏时原子备份 .corrupt-*.bak 并阻断静默覆盖", async () => {
    const projectRoot = await makeProjectFixture("corrupt");

    // 1) dreamina-bindings.json ENOENT -> 空绑定
    const emptyBindings = await readDreaminaBindings(projectRoot);
    expect(emptyBindings.canvas).toBeNull();

    // 写入损坏 JSON -> readDreaminaBindings 备份 .corrupt-*.bak 并抛错
    const bindingsFile = dreaminaBindingsPath(projectRoot);
    mkdirSync(path.dirname(bindingsFile), { recursive: true });
    writeFileSync(bindingsFile, "{corrupt-dreamina-json", "utf8");
    await expect(readDreaminaBindings(projectRoot)).rejects.toBeInstanceOf(CorruptDreaminaBindingsError);
    await expect(
      bindDreaminaCanvas(projectRoot, {
        canvasId: "c-01",
        title: "should-not-overwrite",
        webUrl: "https://jimeng.jianying.com/ai-tool/canvas/c-01",
      }),
    ).rejects.toBeInstanceOf(CorruptDreaminaBindingsError);
    expect(readFileSync(bindingsFile, "utf8")).toBe("{corrupt-dreamina-json");
    const avwFiles = readdirSync(path.dirname(bindingsFile));
    const bindingsBak = avwFiles.filter((f) => f.startsWith("dreamina-bindings.json.corrupt-") && f.endsWith(".bak"));
    expect(bindingsBak.length).toBe(1);
    expect(readFileSync(path.join(path.dirname(bindingsFile), bindingsBak[0]!), "utf8")).toBe("{corrupt-dreamina-json");

    // 2) references.json 损坏 -> 备份并阻断导入覆盖
    const refsFile = path.join(projectRoot, ".cranefilm", "references.json");
    writeFileSync(refsFile, "not-valid-json", "utf8");
    await expect(readReferencesIndex(projectRoot)).rejects.toBeInstanceOf(CorruptReferencesIndexError);
    await expect(listReferences(projectRoot)).rejects.toBeInstanceOf(CorruptReferencesIndexError);
    const importRes = await importReferenceAsset(projectRoot, {
      bytesBase64: buildValidMockPngBuffer().toString("base64"),
      fileName: "test.png",
    });
    expect(importRes.ok).toBe(false);
    if (!importRes.ok) {
      expect(importRes.code).toBe("references-index-corrupt");
    }
    expect(readFileSync(refsFile, "utf8")).toBe("not-valid-json");
    const refsBak = readdirSync(path.dirname(refsFile)).filter(
      (f) => f.startsWith("references.json.corrupt-") && f.endsWith(".bak"),
    );
    expect(refsBak.length).toBe(1);
  });

  it("F-P1-34: 统一安全媒体校验拦截点前缀隐藏文件/符号链接/非媒体后缀/伪造魔数/超限文件（含三处调用方）", async () => {
    const projectRoot = await makeProjectFixture("safe-media");
    const outsideDir = await makeTempDir("avw-r2b-outside-");

    writeFileSync(path.join(projectRoot, ".env"), "SECRET=1\n", "utf8");
    mkdirSync(path.join(projectRoot, ".git"), { recursive: true });
    writeFileSync(path.join(projectRoot, ".git", "config.png"), buildValidMockPngBuffer());
    mkdirSync(path.join(projectRoot, "assets", "refs"), { recursive: true });
    writeFileSync(path.join(projectRoot, "assets", "refs", "fake.png"), Buffer.from("plain text not png"));
    writeFileSync(path.join(projectRoot, "assets", "refs", "notes.txt"), Buffer.from("hello"));
    const validPng = buildValidMockPngBuffer();
    const validPngPath = path.join(projectRoot, "assets", "refs", "valid.png");
    writeFileSync(validPngPath, validPng);
    const validSha = createHash("sha256").update(validPng).digest("hex");

    const outsidePng = path.join(outsideDir, "outside.png");
    writeFileSync(outsidePng, validPng);
    const junctionTarget = path.join(projectRoot, "assets", "linked-out");
    let junctionCreated = false;
    try {
      symlinkSync(outsideDir, junctionTarget, process.platform === "win32" ? "junction" : "dir");
      junctionCreated = true;
    } catch {
      junctionCreated = false;
    }

    // 1) assertSafeProjectMediaReference 直接校验
    await expect(assertSafeProjectMediaReference(projectRoot, ".env")).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, ".git/config.png")).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, ".cranefilm/dreamina-bindings.json")).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, "assets/refs/notes.txt")).rejects.toMatchObject({
      code: "media-ref-extension-invalid",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, "assets/refs/fake.png")).rejects.toMatchObject({
      code: "media-ref-magic-invalid",
    });
    await expect(
      assertSafeProjectMediaReference(projectRoot, "assets/refs/valid.png", { maxBytes: 10 }),
    ).rejects.toMatchObject({
      code: "media-ref-size-invalid",
    });
    if (junctionCreated) {
      await expect(
        assertSafeProjectMediaReference(projectRoot, "assets/linked-out/outside.png"),
      ).rejects.toBeInstanceOf(SafeMediaRefError);
    }

    const okRef = await assertSafeProjectMediaReference(projectRoot, "assets/refs/valid.png");
    expect(okRef.relPath).toBe("assets/refs/valid.png");
    expect(okRef.size).toBe(validPng.length);

    // 2) batch-authorization verifyReferences 调用点拦截
    await expect(
      verifyReferences(projectRoot, [{ path: ".git/config.png", version: "1", sha256: validSha }]),
    ).rejects.toThrow();
    await expect(
      verifyReferences(projectRoot, [{ path: "assets/refs/fake.png", version: "1", sha256: validSha }]),
    ).rejects.toThrow();
    await expect(
      verifyReferences(projectRoot, [{ path: "assets/refs/valid.png", version: "1", sha256: validSha }]),
    ).resolves.toBeUndefined();

    // 3) dreamina-platform 调用点拦截（报价阶段校验参考图）
    const binDir = await makeTempDir("avw-r2b-dreamina-ref-");
    const dreaminaStub = createNodeStubScript(
      binDir,
      "dreamina-ref-stub",
      `
const args = process.argv.slice(2);
const cmd = args.slice(0, 2).join(" ");
if (cmd === "auth status") {
  console.log(JSON.stringify({ ok: true, data: { authenticated: true, accountLabel: "stub" } }));
} else if (cmd === "canvas list") {
  console.log(JSON.stringify({ ok: true, data: { items: [] } }));
} else if (cmd === "canvas create") {
  console.log(JSON.stringify({ ok: true, data: { projectId: "c-ref-1", title: "ref", webUrl: "https://jimeng.jianying.com/ai-tool/canvas/c-ref-1" } }));
} else {
  console.log(JSON.stringify({ ok: true, data: {} }));
}
`,
    );
    const dreamina = createDreaminaGenerationPlatform({
      runner: createDreaminaCliRunner({ env: { ...process.env, [DREAMINA_CLI_PATH_ENV_VAR]: dreaminaStub } }),
    });
    const fakeQuote = await dreamina.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "shot-1",
      purpose: "首帧",
      prompt: "test",
      references: [{ path: "assets/refs/fake.png" }],
    });
    expect(fakeQuote.ok).toBe(false);
    expect(fakeQuote.code).toBe("dreamina-reference-format-invalid");

    const hiddenQuote = await dreamina.quoteGeneration({
      projectRoot,
      category: "keyframe",
      objectId: "shot-1",
      purpose: "首帧",
      prompt: "test",
      references: [{ path: ".git/config.png" }],
    });
    expect(hiddenQuote.ok).toBe(false);
    expect(hiddenQuote.code).toBe("dreamina-reference-path-invalid");

    // 4) libtv-platform 调用点拦截（submit 前参考图安全校验）
    const libtv = createLibTvGenerationPlatform({
      getConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: "http://127.0.0.1:19999",
        canvasBaseUrl: "http://127.0.0.1:19999",
        canvasId: "c-1",
        allowInsecureLocalHttp: true,
      }),
      getCredentials: () => ({
        credentials: {
          usertoken: "ut_stub_123",
          useruuid: "u_123",
          webid: "w_123",
        },
        error: null,
      }),
    });
    await expect(
      libtv.submit({
        projectRoot,
        category: "keyframe",
        objectId: "shot-1",
        purpose: "首帧",
        prompt: "test",
        model: "lib-image-2.6-s",
        aspect: "16:9",
        count: 1,
        references: [{ path: "assets/refs/fake.png", order: 1 }],
      }),
    ).rejects.toMatchObject({ code: "generation-reference-invalid" });
  });

  it("F-P1-43: dreamina-bindings 严格强制 https://、拦截 punycode/IDN 与非官方即梦域名", async () => {
    const projectRoot = await makeProjectFixture("url-whitelist");

    await expect(
      bindDreaminaCanvas(projectRoot, {
        canvasId: "c-http",
        title: "http",
        webUrl: "http://jimeng.jianying.com/ai-tool/canvas/c-http",
      }),
    ).rejects.toThrow(/https/u);

    await expect(
      bindDreaminaCanvas(projectRoot, {
        canvasId: "c-evil",
        title: "evil",
        webUrl: "https://evil.example.invalid/canvas/1",
      }),
    ).rejects.toThrow(/白名单/u);

    await expect(
      bindDreaminaCanvas(projectRoot, {
        canvasId: "c-idn",
        title: "idn",
        webUrl: "https://xn--bcher-kva.jianying.com/canvas/1",
      }),
    ).rejects.toThrow(/punycode|IDN/iu);

    await expect(
      bindDreaminaCanvas(projectRoot, {
        canvasId: "c-unicode-idn",
        title: "unicode-idn",
        webUrl: "https://j\u0131meng.jianying.com/canvas/1",
      }),
    ).rejects.toThrow(/punycode|IDN/iu);

    const bound = await bindDreaminaCanvas(projectRoot, {
      canvasId: "c-ok",
      title: "official",
      webUrl: "https://dreamina.capcut.com/ai-tool/canvas/c-ok",
    });
    expect(bound.canvas?.webUrl).toBe("https://dreamina.capcut.com/ai-tool/canvas/c-ok");
  });

  it("F-P1-52: /api/media/ingest 将 assembleContentTree 纳入 withProjectWriteLock 锁内执行", async () => {
    const projectRoot = await makeProjectFixture("ingest-lock");
    const externalSourceDir = await makeTempDir("avw-r2b-ingest-src-");
    const pngFile = path.join(externalSourceDir, "shot_001.png");
    writeFileSync(pngFile, buildValidMockPngBuffer());
    const mp4File = path.join(externalSourceDir, "clip_001.mp4");
    writeFileSync(mp4File, buildValidMockMp4Buffer());

    const svc = await setupHttpService();
    await svc.request("POST", "/api/project/open", { path: projectRoot });
    await svc.request("PUT", "/api/settings", { writeMode: "write" });

    const resJson = await svc.request("POST", "/api/media/ingest", {
      mode: "batch",
      sourceDir: externalSourceDir,
      dryRun: false,
    });
    expect(resJson.status).toBe(200);
    expect(resJson.json.ok).toBe(true);
    expect(resJson.json.data?.mode).toBe("batch");

    // 验证源码中 assembleContentTree 位于 withProjectWriteLock 回调内部
    const routesSource = await readFile(
      path.resolve(process.cwd(), "src/service/routes/generation-routes.ts"),
      "utf8",
    ).catch(() =>
      readFile(
        path.resolve(process.cwd(), "apps/desktop/src/service/routes/generation-routes.ts"),
        "utf8",
      ),
    );
    const ingestIdx = routesSource.indexOf('if (pathname === "/api/media/ingest")');
    const lockIdx = routesSource.indexOf("withProjectWriteLock(projectRoot", ingestIdx);
    const assembleIdx = routesSource.indexOf("assembleContentTree(projectRoot", lockIdx);
    const refreshIdx = routesSource.indexOf("session.refreshProject()", lockIdx);
    expect(ingestIdx).toBeGreaterThan(-1);
    expect(lockIdx).toBeGreaterThan(ingestIdx);
    expect(assembleIdx).toBeGreaterThan(lockIdx);
    expect(assembleIdx).toBeLessThan(refreshIdx);
    expect(existsSync(mp4File)).toBe(true);
  });
});
