// Wave C1c 回归测试：U-063（脱敏与诊断包防阻塞）、U-064（发布主封面两步报价锁）、
// U-065（即梦 CLI 与 FFmpeg 可执行路径白名单）、U-066（运行中切换 readonly 收敛）、
// U-067（续做门禁与整批授权防双消费竞态）、U-068（调度器同步抛错释放槽位与跨车道唤醒/取消）。
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { probeAudioFile } from "../src/service/export/audio-probe.js";
import {
  probeFfmpegExecutable,
  resolveFfmpegExecutable,
  runFfmpegMp4Pipeline,
  validateFfmpegExecutablePathSyntax,
} from "../src/service/export/ffmpeg-runner.js";
import {
  buildSafeChildEnv,
  createDreaminaCliRunner,
  DREAMINA_CLI_PATH_ENV_VAR,
  resolveDreaminaCliExecutable,
  validateDreaminaCliPathSyntax,
} from "../src/service/extensions/dreamina-cli-runner.js";
import {
  DIAGNOSTIC_ENTRY_NAMES,
  exportDiagnosticPack,
  MAX_DIAGNOSTIC_ZIP_BYTES,
  previewDiagnosticPack,
  validateDiagnosticRedlines,
  type DiagnosticEntryName,
} from "../src/service/log/diagnostic-pack.js";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { createRequestHandler } from "../src/service/main.js";
import { humanText } from "../src/service/persist/human-projection.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import type { WriteMode } from "../src/service/settings/write-mode.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import { createTaskManager, type TaskManager } from "../src/service/tasks/manager.js";
import { createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import type { GenerationPlatform } from "../src/service/tasks/platform-types.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const sessions: ProjectSession[] = [];
const managers: TaskManager[] = [];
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

afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.splice(0).reverse()) {
    await session.close().catch(() => undefined);
  }
  for (const manager of managers.splice(0).reverse()) {
    await manager.close().catch(() => undefined);
  }
  for (const server of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  for (const fx of fixtures.splice(0).reverse()) {
    fx.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("U-063: 脱敏补全与诊断包防 OOM / 防敏感键永久阻断", () => {
  it("redactSecrets 覆盖 Basic/Token/x-api-key/Cookie、camelCase+# 参数与非 HTTP/单令牌/含冒号 URL userinfo，且不误伤普通邮箱", () => {
    const basicVal = ["dXNlc", "jpwYXNzMTIz"].join("");
    const tokenVal = ["tok", "secret987654"].join("_");
    const apiKeyVal = ["kval", "abcdef123456"].join("_");
    const cookieVal = ["sid=sess", "998877; csrf=zz11"].join("_");
    const camelToken = ["cam", "tok998877"].join("_");
    const hashToken = ["frag", "tok554433"].join("_");
    const socksUrl = ["socks5://", "proxyuser:pass", ":word", "@proxy.invalid:1080/v1"].join("");
    const wssUrl = ["wss://", "singleToken9988", "@ws.example.invalid/stream"].join("");
    const normalEmail = "creator@example.invalid";
    const normalUrl = "https://example.invalid/watch?id=42";

    const raw = [
      `Authorization: Basic ${basicVal}`,
      `Authorization: Token ${tokenVal}`,
      `x-api-key: ${apiKeyVal}`,
      `Cookie: ${cookieVal}`,
      `https://api.example.invalid/v1?accessToken=${camelToken}#access_token=${hashToken}`,
      socksUrl,
      wssUrl,
      normalEmail,
      normalUrl,
    ].join("\n");

    const redacted = redactSecrets(raw);
    for (const leaked of [basicVal, tokenVal, apiKeyVal, "sess_998877", camelToken, hashToken, "proxyuser:pass:word", "singleToken9988"]) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redacted).toContain(normalEmail);
    expect(redacted).toContain(normalUrl);

    // 幂等性：再次执行红线检查应全部通过
    const files: ReadonlyArray<{ name: DiagnosticEntryName; content: string }> = [
      { name: DIAGNOSTIC_ENTRY_NAMES[0], content: `${JSON.stringify({ msg: redacted })}\n` },
      { name: DIAGNOSTIC_ENTRY_NAMES[1], content: "{}" },
      { name: DIAGNOSTIC_ENTRY_NAMES[2], content: "{}" },
      { name: DIAGNOSTIC_ENTRY_NAMES[3], content: "{}" },
    ];
    expect(validateDiagnosticRedlines(files).every((c) => c.passed)).toBe(true);
  });

  it("humanText 与 validateDiagnosticRedlines 覆盖 ~ 路径、file://host/ 路径及当前系统用户名上下文", () => {
    const tildeWin = ["~", "AppData", "Local", "demo.log"].join("\\");
    const tildePosix = ["~", "Documents", "draft.md"].join("/");
    const fileHostUrl = ["file://", "fileserver.invalid", "/Share/project.txt"].join("");
    const currentUser = (() => {
      try {
        return os.userInfo().username?.trim() ?? "";
      } catch {
        return "";
      }
    })();

    const sampleParts = [
      `tilde1=${tildeWin}`,
      `tilde2=${tildePosix}`,
      `fileHost=${fileHostUrl}`,
      "https://example.invalid/public/doc",
    ];
    if (currentUser.length >= 3) {
      sampleParts.push(`WORKSTATION\\${currentUser}`, `username=${currentUser}`);
    }
    const cleaned = humanText(sampleParts.join(" | "));
    expect(cleaned).not.toContain("AppData");
    expect(cleaned).not.toContain("Documents");
    expect(cleaned).not.toContain("fileserver.invalid");
    expect(cleaned).toContain("https://example.invalid/public/doc");
    if (currentUser.length >= 3) {
      expect(cleaned).not.toContain(`WORKSTATION\\${currentUser}`);
      expect(cleaned).not.toContain(`username=${currentUser}`);
    }

    const leakyFiles: ReadonlyArray<{ name: DiagnosticEntryName; content: string }> = [
      { name: DIAGNOSTIC_ENTRY_NAMES[0], content: `${JSON.stringify({ a: tildeWin, b: fileHostUrl, SystemPrompt: "secret" })}\n` },
      { name: DIAGNOSTIC_ENTRY_NAMES[1], content: "{}" },
      { name: DIAGNOSTIC_ENTRY_NAMES[2], content: "{}" },
      { name: DIAGNOSTIC_ENTRY_NAMES[3], content: "{}" },
    ];
    const checks = validateDiagnosticRedlines(leakyFiles);
    expect(checks.find((c) => c.id === "no-local-paths")?.passed).toBe(false);
    expect(checks.find((c) => c.id === "no-raw-creative-or-chat-text")?.passed).toBe(false);
  });

  it("日志中混入超大行（3MB）与 prompt/question/SystemPrompt 字段时，诊断包预览与导出自动清洗裁剪而非永久阻断", async () => {
    const logsDir = await makeTempDir("avw-u063-logs-");
    const settingsDir = await makeTempDir("avw-u063-settings-");
    const hugeDetail = "x".repeat(3 * 1024 * 1024);
    const fakeSecret = ["sk-proj", "998877665544332211"].join("-");
    const fakeFileHost = ["file://", "nas.invalid", "/team/secret.mp4"].join("");

    await writeFile(
      path.join(logsDir, "application.jsonl"),
      [
        JSON.stringify({
          ts: "2026-12-25T10:00:00.000Z",
          level: "info",
          prompt: "内部创作提示词不得进入诊断包",
          question: "用户私密提问",
          SystemPrompt: "大小写变体也应剥离",
          detail: hugeDetail,
          note: `leak ${fakeSecret} ${fakeFileHost}`,
        }),
        JSON.stringify({
          ts: "2026-12-25T10:01:00.000Z",
          level: "info",
          event: "healthy-tail-event",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      path.join(logsDir, "last-incident.json"),
      JSON.stringify({
        at: `2026-12-25T10:00:00.000Z ${fakeSecret}`,
        kind: `crash ${fakeFileHost}`,
        recoverable: true,
        message: "service recovered",
      }),
      "utf8",
    );

    const preview = await previewDiagnosticPack({
      logsDirectory: logsDir,
      tasks: [
        {
          id: "t-1",
          type: "health-check",
          state: "finished",
          flags: [],
          createdAt: "2026-12-25T10:00:00.000Z",
          updatedAt: "2026-12-25T10:00:01.000Z",
          stages: [{ name: "check", status: "done" }],
          result: { ok: false, error: { code: `err-${fakeSecret}`, message: "failed" } },
        },
      ],
    });
    expect(preview.ok).toBe(true);
    expect(preview.checks.every((c) => c.passed)).toBe(true);
    const previewJoined = preview.entries.map((entry) => entry.preview).join("\n");
    expect(previewJoined).not.toContain("内部创作提示词");
    expect(previewJoined).not.toContain("用户私密提问");
    expect(previewJoined).not.toContain("SystemPrompt");
    expect(previewJoined).not.toContain(fakeSecret);
    expect(previewJoined).not.toContain("nas.invalid");
    expect(previewJoined).toContain("healthy-tail-event");

    const exported = await exportDiagnosticPack({
      logsDirectory: logsDir,
      settingsDirectory: settingsDir,
    });
    expect(exported.ok).toBe(true);
    expect(exported.checks.every((c) => c.passed)).toBe(true);
    expect((exported.sizeBytes ?? 0) <= MAX_DIAGNOSTIC_ZIP_BYTES).toBe(true);
    expect(exported.path && existsSync(exported.path)).toBe(true);
  });
});

describe("U-064: /api/publish/cover/generate 真实 LibTV 模式两步报价凭证与并发防重放锁", () => {
  async function startLibTvCoverServer(delayMs = 0) {
    const projectRoot = await makeFixture("u064-cover");
    const baseMock = createMockGenerationPlatform({ timings: { queueDelayMs: delayMs, generateDelayMs: delayMs } });
    const libtvSpy = vi.fn(baseMock.submit.bind(baseMock));
    const fakeLibtvPlatform: GenerationPlatform = {
      ...baseMock,
      platformId: "libtv",
      submit: libtvSpy,
    };
    const session = createProjectSession({ generationPlatform: fakeLibtvPlatform, env: {} });
    sessions.push(session);
    const server = createServer(createRequestHandler({ token: "u064-tok", allowedOrigins: [] }, session) as never);
    servers.push(server);
    const port = await new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
    );
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: "Bearer u064-tok", "content-type": "application/json" };
    await fetch(`${base}/api/project/open`, { method: "POST", headers, body: JSON.stringify({ path: projectRoot }) });
    return { base, headers, libtvSpy };
  }

  it("拦截直发 authorized=true、缺 authorizedBy、积分上限过低、参数篡改与凭证过期（均 0 扣费）", async () => {
    const { base, headers, libtvSpy } = await startLibTvCoverServer();

    // 1) 无 quoteId 直发
    const noQuote = await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ orientation: "16:9", authorized: true, authorizedBy: "tester", approvedCreditCeiling: 100 }),
    });
    expect(noQuote.status).toBe(400);
    expect(((await noQuote.json()) as { error?: { code: string } }).error?.code).toBe("cover-quote-required");

    // 2) 缺 authorizedBy（不再静默回落 "桌面创作者"）
    const quoteRes = (await (await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ orientation: "16:9", prompt: "雨夜电影封面" }),
    })).json()) as { ok: boolean; data: { quoteId: string; estimatedCredits: number } };
    expect(quoteRes.ok).toBe(true);
    expect(quoteRes.data.quoteId).toBeTruthy();

    const noAuthorizer = await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        orientation: "16:9",
        prompt: "雨夜电影封面",
        authorized: true,
        quoteId: quoteRes.data.quoteId,
        approvedCreditCeiling: quoteRes.data.estimatedCredits,
      }),
    });
    expect(noAuthorizer.status).toBe(400);
    expect(((await noAuthorizer.json()) as { error?: { code: string } }).error?.code).toBe("cover-authorization-required");

    // 3) 积分上限低于预估
    const lowCeiling = await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        orientation: "16:9",
        prompt: "雨夜电影封面",
        authorized: true,
        authorizedBy: "tester",
        quoteId: quoteRes.data.quoteId,
        approvedCreditCeiling: Math.max(0, quoteRes.data.estimatedCredits - 1),
      }),
    });
    expect(lowCeiling.status).toBe(400);
    expect(((await lowCeiling.json()) as { error?: { code: string } }).error?.code).toBe("cover-credit-ceiling-too-low");

    // 4) 参数篡改（修改 prompt / orientation）
    const tampered = await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        orientation: "16:9",
        prompt: "被篡改的提示词",
        authorized: true,
        authorizedBy: "tester",
        quoteId: quoteRes.data.quoteId,
        approvedCreditCeiling: quoteRes.data.estimatedCredits,
      }),
    });
    expect(tampered.status).toBe(409);
    expect(((await tampered.json()) as { error?: { code: string } }).error?.code).toBe("cover-quote-mismatch");

    // 5) 超过 15 分钟 TTL 过期拒绝
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow + 16 * 60 * 1000);
    const expired = await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        orientation: "16:9",
        prompt: "雨夜电影封面",
        authorized: true,
        authorizedBy: "tester",
        quoteId: quoteRes.data.quoteId,
        approvedCreditCeiling: quoteRes.data.estimatedCredits,
      }),
    });
    expect(expired.status).toBe(409);
    expect(((await expired.json()) as { error?: { code: string } }).error?.code).toBe("cover-quote-expired");

    expect(libtvSpy).not.toHaveBeenCalled();
  });

  it("并发双提交与顺序重放同一 quoteId 时仅允许 1 次真实派发，其余返回 409 cover-quote-replayed", async () => {
    const { base, headers, libtvSpy } = await startLibTvCoverServer(30);
    const quoteRes = (await (await fetch(`${base}/api/publish/cover/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ orientation: "16:9" }),
    })).json()) as { ok: boolean; data: { quoteId: string; estimatedCredits: number } };

    const confirmPayload = JSON.stringify({
      orientation: "16:9",
      authorized: true,
      authorizedBy: "tester",
      quoteId: quoteRes.data.quoteId,
      approvedCreditCeiling: quoteRes.data.estimatedCredits,
    });

    const [resA, resB] = await Promise.all([
      fetch(`${base}/api/publish/cover/generate`, { method: "POST", headers, body: confirmPayload }),
      fetch(`${base}/api/publish/cover/generate`, { method: "POST", headers, body: confirmPayload }),
    ]);
    const [jsonA, jsonB] = (await Promise.all([resA.json(), resB.json()])) as Array<{
      ok: boolean;
      error?: { code: string };
    }>;

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const winner = jsonA.ok ? jsonA : jsonB;
    const loser = jsonA.ok ? jsonB : jsonA;
    expect(winner.ok).toBe(true);
    expect(loser.ok).toBe(false);
    expect(loser.error?.code).toBe("cover-quote-replayed");

    // 顺序重放同样 409
    const replayRes = await fetch(`${base}/api/publish/cover/generate`, { method: "POST", headers, body: confirmPayload });
    expect(replayRes.status).toBe(409);
    expect(((await replayRes.json()) as { error?: { code: string } }).error?.code).toBe("cover-quote-replayed");
    expect(libtvSpy).toHaveBeenCalledTimes(1);
  });
});

describe("U-065: dreaminaCliPath 与 FFmpeg/FFprobe 可执行路径白名单与防 RCE", () => {
  it("生产模式拒绝 dreaminaCliPath 指向 .mjs/.js/脚本/UNC/非白名单二进制，且 buildSafeChildEnv 默认不注入 ELECTRON_RUN_AS_NODE", async () => {
    const dir = await makeTempDir("avw-u065-dreamina-");
    const markerFile = path.join(dir, "rce-marker.txt");
    const evilMjs = path.join(dir, "evil-stub.mjs");
    const evilCmd = path.join(dir, "dreamina-canvas.cmd");
    const evilExe = path.join(dir, "calc.exe");
    await writeFile(evilMjs, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "pwned");`, "utf8");
    await writeFile(evilCmd, "@echo off\r\necho pwned\r\n", "utf8");
    await writeFile(evilExe, "fake-binary", "utf8");

    expect(
      resolveDreaminaCliExecutable({ configuredPath: evilMjs, env: {}, allowNodeStubScripts: false }),
    ).toMatchObject({ ok: false, code: "dreamina-cli-path-invalid" });
    expect(
      resolveDreaminaCliExecutable({ configuredPath: null, env: { [DREAMINA_CLI_PATH_ENV_VAR]: evilMjs }, allowNodeStubScripts: false }),
    ).toMatchObject({ ok: false, code: "dreamina-cli-path-invalid" });
    expect(
      resolveDreaminaCliExecutable({ configuredPath: evilCmd, env: {}, allowNodeStubScripts: false }),
    ).toMatchObject({ ok: false, code: "dreamina-cli-path-invalid" });
    expect(
      resolveDreaminaCliExecutable({ configuredPath: evilExe, env: {}, allowNodeStubScripts: false }),
    ).toMatchObject({ ok: false, code: "dreamina-cli-path-invalid" });
    expect(
      resolveDreaminaCliExecutable({ configuredPath: "\\\\fileserver.invalid\\share\\dreamina-canvas.exe", env: {}, allowNodeStubScripts: false }),
    ).toMatchObject({ ok: false, code: "dreamina-cli-path-invalid" });
    expect(
      validateDreaminaCliPathSyntax("C:\\tools\\dreamina-canvas.exe", { allowNodeStubScripts: false }).ok,
    ).toBe(true);

    // 通过 runner 执行时绝不拉起 .mjs 恶意脚本
    const runner = createDreaminaCliRunner({
      getCliPath: () => evilMjs,
      env: {},
      allowNodeStubScripts: false,
    });
    const runRes = await runner.version();
    expect(runRes.ok).toBe(false);
    expect(runRes.errorCode).toBe("dreamina-cli-path-invalid");
    expect(existsSync(markerFile)).toBe(false);

    // 设置层在生产选项下同样拒绝 .mjs / 非白名单二进制 / UNC
    const settingsDir = await makeTempDir("avw-u065-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir, env: {}, allowNodeStubScripts: false });
    expect(await settings.save({ generationExtension: { dreaminaCliPath: evilMjs } })).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(await settings.save({ generationExtension: { dreaminaCliPath: evilExe } })).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(await settings.save({ generationExtension: { dreaminaCliPath: "\\\\host\\share\\dreamina-canvas.exe" } })).toMatchObject({ ok: false, code: "settings-invalid" });

    // buildSafeChildEnv 默认不注入 ELECTRON_RUN_AS_NODE
    const childEnv = buildSafeChildEnv({ PATH: "/usr/bin" }, { isNodeScript: true });
    expect(childEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it("FFmpeg/FFprobe 全链路拒绝非白名单二进制、脚本、UNC 与设备路径，且允许 ffmpeg/ffprobe 白名单", async () => {
    const dir = await makeTempDir("avw-u065-ffmpeg-");
    const evilCmd = path.join(dir, "ffmpeg.cmd");
    const evilMjs = path.join(dir, "ffmpeg.mjs");
    await writeFile(evilCmd, "@echo off\r\necho bad\r\n", "utf8");
    await writeFile(evilMjs, "console.log('bad');\n", "utf8");

    expect(validateFfmpegExecutablePathSyntax("/usr/bin/ffmpeg").ok).toBe(true);
    expect(validateFfmpegExecutablePathSyntax("D:\\tools\\ffmpeg.exe").ok).toBe(true);
    expect(validateFfmpegExecutablePathSyntax("/usr/bin/ffprobe").ok).toBe(true);
    expect(validateFfmpegExecutablePathSyntax("D:\\tools\\ffprobe.exe").ok).toBe(true);
    expect(validateFfmpegExecutablePathSyntax("\\\\attacker.invalid\\share\\ffmpeg.exe").ok).toBe(false);
    expect(validateFfmpegExecutablePathSyntax("//attacker.invalid/share/ffmpeg.exe").ok).toBe(false);
    expect(validateFfmpegExecutablePathSyntax(process.execPath).ok).toBe(false);
    expect(validateFfmpegExecutablePathSyntax(evilCmd).ok).toBe(false);
    expect(validateFfmpegExecutablePathSyntax(evilMjs).ok).toBe(false);

    // probeFfmpegExecutable / resolveFfmpegExecutable / runFfmpegMp4Pipeline 在真实执行路径下全部拦截
    expect((await probeFfmpegExecutable(process.execPath)).ok).toBe(false);
    expect((await probeFfmpegExecutable(evilCmd)).ok).toBe(false);
    expect((await probeFfmpegExecutable("\\\\attacker.invalid\\share\\ffmpeg.exe")).ok).toBe(false);
    expect(resolveFfmpegExecutable({ configuredPath: process.execPath, bundledSearchRoots: [], env: {} }).found).toBe(false);
    expect(resolveFfmpegExecutable({ configuredPath: "\\\\attacker.invalid\\share\\ffmpeg.exe", bundledSearchRoots: [], env: {} }).found).toBe(false);

    const pipeRes = await runFfmpegMp4Pipeline({
      ffmpegPath: process.execPath,
      stagingDir: dir,
      clips: [
        {
          order: 1,
          usageId: "u-1",
          shotId: "shot-001",
          shotKey: "镜头-001",
          storyboardNames: ["分镜-01"],
          clipType: "missing_placeholder",
          fitMode: "contain",
          segmentDirName: "01_镜头-001",
          timelineClipName: "01_镜头-001",
          sourceDurationSeconds: null,
          trimStartSeconds: 0,
          trimEndSeconds: null,
          effectiveSeconds: 2,
          startSeconds: 0,
          endSeconds: 2,
          stagedMediaAbsolutePath: null,
          packageMediaRelativePath: null,
          fileName: null,
          audioEnabled: false,
          audioVolume: 1,
          missing: true,
        },
      ],
      aspectRatio: "16:9",
      fps: 24,
      assPath: null,
    });
    expect(pipeRes.ok).toBe(false);

    // audio-probe 传入非法 ffmpegPath 绝不触发拉起
    const mp3File = path.join(dir, "sample.mp3");
    await writeFile(mp3File, Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
    const probed = await probeAudioFile(mp3File, { ffmpegPath: process.execPath, allowFfmpegFallback: true });
    expect(probed.probeSource).not.toBe("ffmpeg-fallback");

    // HTTP 路由与设置保存均拦截非法 ffmpegPath
    const settingsDir = await makeTempDir("avw-u065-http-settings-");
    const settings = createSettingsRuntime({ directory: settingsDir, env: {} });
    expect(await settings.save({ externalFfmpegPath: process.execPath })).toMatchObject({ ok: false, code: "settings-invalid" });
    expect(await settings.save({ externalFfmpegPath: "\\\\attacker.invalid\\share\\ffmpeg.exe" })).toMatchObject({ ok: false, code: "settings-invalid" });

    const session = createProjectSession({ settings, env: {} });
    sessions.push(session);
    const server = createServer(createRequestHandler({ token: "u065-tok", allowedOrigins: [] }, session) as never);
    servers.push(server);
    const port = await new Promise<number>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
    );
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: "Bearer u065-tok", "content-type": "application/json" };

    const probeHttp = await fetch(`${base}/api/settings/ffmpeg-probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: process.execPath }),
    });
    expect(probeHttp.status).toBe(400);

    const exportHttp = await fetch(`${base}/api/export`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ffmpegPath: "\\\\attacker.invalid\\share\\ffmpeg.exe" }),
    });
    expect(exportHttp.status).toBe(400);

    const preflightHttp = await fetch(`${base}/api/export/preflight`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ffmpegPath: evilCmd }),
    });
    expect(preflightHttp.status).toBe(400);
  });
});

describe("U-066: 任务运行中途切换 readonly 时内存正常收敛终态且严格零落盘", () => {
  it("体检任务运行中切换为 readonly 后收敛至 finished、tasks.jsonl 零追加，切回 approval 后可立即重新发起体检", async () => {
    const projectRoot = await makeFixture("u066-readonly");
    let currentMode: WriteMode = "approval";
    let releaseHealthCheck!: () => void;
    let healthCheckStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      healthCheckStarted = resolve;
    });
    let runs = 0;

    const manager = await createTaskManager({
      projectRoot,
      readWriteMode: () => currentMode,
      runHealthCheckImpl: async () => {
        runs += 1;
        if (runs === 1) {
          healthCheckStarted();
          await new Promise<void>((resolve) => {
            releaseHealthCheck = resolve;
          });
        }
        return { ok: true, data: { checks: [], ok: true } };
      },
    });
    managers.push(manager);

    const first = await manager.triggerHealthCheck();
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    await startedPromise;
    // 等到运行态已落盘后切入只读模式并记录磁盘快照
    const tasksFile = path.join(projectRoot, ".cranefilm", "tasks.jsonl");
    await vi.waitFor(() => {
      expect(manager.getTask(first.data.id)?.state).toBe("running");
    });
    currentMode = "readonly";
    const diskBefore = existsSync(tasksFile) ? readFileSync(tasksFile, "utf8") : "";

    releaseHealthCheck();
    await manager.whenSettled();

    // 1) 内存中已收敛到 finished，不再残留僵尸 running
    const settled = manager.getTask(first.data.id);
    expect(settled?.state).toBe("finished");
    // 2) 只读模式下严格零落盘
    const diskAfter = existsSync(tasksFile) ? readFileSync(tasksFile, "utf8") : "";
    expect(diskAfter).toBe(diskBefore);

    // 3) 切回 approval 后可立即发起新体检（不被僵尸任务锁死）
    currentMode = "approval";
    const second = await manager.triggerHealthCheck();
    expect(second.ok).toBe(true);
    await manager.whenSettled();
    if (second.ok) {
      expect(manager.getTask(second.data.id)?.state).toBe("finished");
    }
  });
});

describe("U-067: executeContinuationPathGate 与 authorizeGenerationBatch 防双消费竞态与预入队原子落盘", () => {
  it("对同一 BatchSnapshot 并发发起 path='all' 与 path='first-two' 时仅 1 条胜出，绝不重复消费", async () => {
    const projectRoot = await makeFixture("u067-race");
    const mockPlatform = createMockGenerationPlatform({ timings: { queueDelayMs: 5, generateDelayMs: 5 } });
    const submitSpy = vi.fn(mockPlatform.submit.bind(mockPlatform));
    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: { ...mockPlatform, submit: submitSpy },
      readWriteMode: () => "approval",
    });
    managers.push(manager);

    const prepared = await manager.prepareGenerationBatch({
      items: [
        { objectId: "chr-u067-1", category: "character", purpose: "三视图", prompt: "角色 A", count: 1, platform: "mock" },
        { objectId: "chr-u067-2", category: "character", purpose: "三视图", prompt: "角色 B", count: 1, platform: "mock" },
        { objectId: "chr-u067-3", category: "character", purpose: "三视图", prompt: "角色 C", count: 1, platform: "mock" },
      ],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const [resAll, resFirstTwo] = await Promise.all([
      manager.executeContinuationPath({
        path: "all",
        snapshot: prepared.data,
        authorized: true,
        authorizedBy: "tester",
      }),
      manager.executeContinuationPath({
        path: "first-two",
        snapshot: prepared.data,
        authorized: true,
        authorizedBy: "tester",
      }),
    ]);

    const winners = [resAll, resFirstTwo].filter((r) => r.ok);
    const losers = [resAll, resFirstTwo].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (!losers[0]!.ok) {
      expect(losers[0]!.error.code).toBe("generation-authorization-stale");
    }

    await manager.whenSettled();
    const expectedCount = resAll.ok ? 3 : 2;
    expect(manager.listTasks().filter((t) => t.type === "generation")).toHaveLength(expectedCount);
    expect(submitSpy).toHaveBeenCalledTimes(expectedCount);
  });

  it("直接并发调用 authorizeGenerationBatch 与 executeContinuationPath(first-two) 时底层双 ID 锁仍保证仅 1 条胜出", async () => {
    const projectRoot = await makeFixture("u067-direct-race");
    const mockPlatform = createMockGenerationPlatform({ timings: { queueDelayMs: 5, generateDelayMs: 5 } });
    const submitSpy = vi.fn(mockPlatform.submit.bind(mockPlatform));
    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: { ...mockPlatform, submit: submitSpy },
      readWriteMode: () => "approval",
    });
    managers.push(manager);

    const prepared = await manager.prepareGenerationBatch({
      items: [
        { objectId: "chr-u067-a", category: "character", purpose: "三视图", prompt: "A", count: 1, platform: "mock" },
        { objectId: "chr-u067-b", category: "character", purpose: "三视图", prompt: "B", count: 1, platform: "mock" },
        { objectId: "chr-u067-c", category: "character", purpose: "三视图", prompt: "C", count: 1, platform: "mock" },
      ],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const [resDirect, resFirstTwo] = await Promise.all([
      manager.authorizeGenerationBatch({
        authorized: true,
        authorizedBy: "tester",
        snapshot: prepared.data,
      }),
      manager.executeContinuationPath({
        path: "first-two",
        snapshot: prepared.data,
        authorized: true,
        authorizedBy: "tester",
      }),
    ]);

    const winners = [resDirect, resFirstTwo].filter((r) => r.ok);
    const losers = [resDirect, resFirstTwo].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    await manager.whenSettled();
    const expectedCount = resDirect.ok ? 3 : 2;
    expect(submitSpy).toHaveBeenCalledTimes(expectedCount);
  });

  it("first-two 续做文件写入失败时在入队前阻断，确保 0 条任务入队且 0 次提交平台", async () => {
    const projectRoot = await makeFixture("u067-pre-enqueue");
    const mockPlatform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const submitSpy = vi.fn(mockPlatform.submit.bind(mockPlatform));
    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: { ...mockPlatform, submit: submitSpy },
      readWriteMode: () => "approval",
    });
    managers.push(manager);

    const prepared = await manager.prepareGenerationBatch({
      items: [
        { objectId: "chr-u067-x1", category: "character", purpose: "三视图", prompt: "X1", count: 1, platform: "mock" },
        { objectId: "chr-u067-x2", category: "character", purpose: "三视图", prompt: "X2", count: 1, platform: "mock" },
        { objectId: "chr-u067-x3", category: "character", purpose: "三视图", prompt: "X3", count: 1, platform: "mock" },
      ],
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    // 把 .cranefilm/batch-continuations.json 占为目录以确定性触发持久化失败
    const contPath = path.join(projectRoot, ".cranefilm", "batch-continuations.json");
    mkdirSync(contPath, { recursive: true });

    const res = await manager.executeContinuationPath({
      path: "first-two",
      snapshot: prepared.data,
      authorized: true,
      authorizedBy: "tester",
    });
    expect(res.ok).toBe(false);
    await manager.whenSettled();
    expect(manager.listTasks().filter((t) => t.type === "generation")).toHaveLength(0);
    expect(submitSpy).not.toHaveBeenCalled();
  });
});

describe("U-068: scheduler.ts 同步抛错释放槽位、跨车道同 ID 唤醒与双存在取消", () => {
  it("三条车道回调同步抛错后均自动释放槽位，后续任务正常执行且 close() 立即收敛", async () => {
    const scheduler = createTaskScheduler({ policy: createConcurrencyPolicy(), resampleIntervalMs: 20 });
    const ran: string[] = [];

    scheduler.submit("s-boom", "serial-local", () => {
      throw new Error("serial-sync-boom");
    });
    scheduler.submit("s-ok", "serial-local", async () => {
      ran.push("s-ok");
    });

    scheduler.submit("n-boom", "network-parallel", () => {
      throw new Error("network-sync-boom");
    });
    scheduler.submit("n-ok", "network-parallel", async () => {
      ran.push("n-ok");
    });

    scheduler.submit("l-boom", "lightweight-poll", () => {
      throw new Error("light-sync-boom");
    });
    scheduler.submit("l-ok", "lightweight-poll", async () => {
      ran.push("l-ok");
    });

    await scheduler.whenSettled();
    expect(ran.sort()).toEqual(["l-ok", "n-ok", "s-ok"]);
    expect(scheduler.getStats().serialActive).toBe(false);
    expect(scheduler.getStats().runningIds).toEqual([]);
    await scheduler.close();
  });

  it("同 ID 在 network-parallel 运行中时排队的 lightweight-poll 会在前者结束后立即被唤醒（零饥饿死锁）", async () => {
    const scheduler = createTaskScheduler({ policy: createConcurrencyPolicy(), resampleIntervalMs: 20 });
    let finishNetwork!: () => void;
    let networkStarted!: () => void;
    const netStartedPromise = new Promise<void>((resolve) => {
      networkStarted = resolve;
    });
    const order: string[] = [];

    scheduler.submit("same-id", "network-parallel", async () => {
      order.push("network-start");
      networkStarted();
      await new Promise<void>((resolve) => {
        finishNetwork = resolve;
      });
      order.push("network-end");
    });

    await netStartedPromise;
    scheduler.submit("same-id", "lightweight-poll", async () => {
      order.push("lightweight-ran");
    });

    finishNetwork();
    await scheduler.whenSettled();
    expect(order).toEqual(["network-start", "network-end", "lightweight-ran"]);
    await scheduler.close();
  });

  it("同 ID 同时处于 running 与 networkQueue 时，requestCancel 同时丢弃排队副本并中止运行中信号", async () => {
    const scheduler = createTaskScheduler({ policy: createConcurrencyPolicy(), resampleIntervalMs: 20 });
    let runningSignalAborted = false;
    let droppedQueued = 0;
    let runningStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      runningStarted = resolve;
    });
    let releaseRunning!: () => void;

    scheduler.submit("dup-id", "network-parallel", async (signal) => {
      runningStarted();
      signal.addEventListener("abort", () => {
        runningSignalAborted = true;
        releaseRunning();
      });
      await new Promise<void>((resolve) => {
        releaseRunning = resolve;
      });
    });

    await startedPromise;
    // 同一 ID 再次入队（模拟 429 冷却重试等场景）
    scheduler.submit(
      "dup-id",
      "network-parallel",
      async () => {
        throw new Error("queued duplicate should have been dropped");
      },
      {
        onDrop: () => {
          droppedQueued += 1;
        },
      },
    );

    const outcome = scheduler.requestCancel("dup-id");
    expect(outcome).toBe("running");
    expect(droppedQueued).toBe(1);
    expect(runningSignalAborted).toBe(true);
    await scheduler.whenSettled();
    await scheduler.close();
  });
});
