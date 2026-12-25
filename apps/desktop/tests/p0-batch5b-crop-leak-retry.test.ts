// Batch 5b P0 专项回归测试（U-012 / U-013 / U-014）：
// - U-012：.cranefilm/cache/crops/<64-hex>.png 精确放行 + 严拦其他隐藏路径/软链/伪造 PNG + freeform preview 安全收口；
// - U-013：发布防泄密扫描/净化（运行期与固定密钥脱敏回显、中文/英文/版本号/UUID/资源编号、占位符、项目相对路径、含空格本机路径、全 6 平台与同抖音去重、误报防护）；
// - U-014：真实付费平台（LibTV）失败重试强校验 confirmed:true，AI 管理入口不可绕过，本地环回桩零真实扣费。
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { registerRedactedSecret, unregisterRedactedSecret } from "../src/service/log/secret-redactor.js";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { cleanPublishBundleLeaks, scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import { cropReferenceImage } from "../src/service/references/crop.js";
import { generateFreeformDraft, previewFreeformOrder } from "../src/service/references/freeform-gen.js";
import { importReferenceAsset } from "../src/service/references/library.js";
import {
  assertSafeProjectMediaReference,
  assertSafeProjectMediaReferenceSync,
  SafeMediaRefError,
} from "../src/service/references/safe-media-ref.js";
import { createAesGcmSecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import {
  DEFAULT_LIBTV_ACCOUNT_BASE_URL,
  DEFAULT_LIBTV_CANVAS_BASE_URL,
  type SettingsRuntime,
} from "../src/service/settings/types.js";
import { verifyReferences } from "../src/service/tasks/batch-authorization.js";
import { LIBTV_GENERATION_API_PATHS } from "../src/service/tasks/libtv-platform.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { buildValidMockPngBuffer, createMockGenerationPlatform } from "../src/service/tasks/mock-platform.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const servers: Server[] = [];
const sessions: ProjectSession[] = [];
const TEST_CODEC_KEY = randomBytes(32);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeProjectFixture(name: string): Promise<string> {
  const fixture = await createHealthCheckFixture(`batch5b-${name}`);
  fixtures.push(fixture);
  return fixture.projectRoot;
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: unknown, baseUrl: string) => void | Promise<void>,
): Promise<{ baseUrl: string }> {
  let baseUrl = "";
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = undefined;
      if (raw.trim().length > 0) {
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          parsed = raw;
        }
      }
      await handler(req, res, parsed, baseUrl);
    })();
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  baseUrl = `http://127.0.0.1:${port}`;
  servers.push(server);
  return { baseUrl };
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等待超时：${label}`);
}

afterAll(async () => {
  for (const session of sessions.splice(0).reverse()) {
    await session.close().catch(() => undefined);
  }
  for (const server of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  for (const fixture of fixtures.splice(0).reverse()) {
    fixture.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Batch 5b · U-012 参考图受管裁切白名单与自由创作预览安全校验", () => {
  it("局部裁切图 .cranefilm/cache/crops/<64-hex>.png 完整通过安全校验、预览与授权，同时严拦其他隐藏路径与伪造文件", async () => {
    const projectRoot = await makeProjectFixture("u012-crop");
    const pngBytes = buildValidMockPngBuffer(24, 24, [30, 120, 210, 255]);
    const imported = await importReferenceAsset(projectRoot, {
      bytesBase64: pngBytes.toString("base64"),
      fileName: "hero.png",
      origin: "external",
      intent: "character",
      strength: "balanced",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    const cropped = await cropReferenceImage(projectRoot, {
      referenceId: imported.item.id,
      rect: { x: 2, y: 2, width: 12, height: 12 },
    });
    expect(cropped.ok).toBe(true);
    if (!cropped.ok) return;
    const cropRel = cropped.crop.relativePath;
    const cropSha = cropped.crop.sha256;
    expect(cropRel).toMatch(/^\.cranefilm\/cache\/crops\/[0-9a-f]{64}\.png$/u);

    // 1. 异步/同步安全校验与 verifyReferences 均放行合法局部裁切图
    const safeAsync = await assertSafeProjectMediaReference(projectRoot, cropRel);
    expect(safeAsync.relPath).toBe(cropRel);
    const safeSync = assertSafeProjectMediaReferenceSync(projectRoot, cropRel);
    expect(safeSync.relPath).toBe(cropRel);
    await expect(
      verifyReferences(projectRoot, [{ path: cropRel, version: "1", sha256: cropSha }]),
    ).resolves.toBeUndefined();

    // 2. 自由创作预览 + 授权下单使用该裁切图全链路通过
    const preview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: "lib-image-2.6-s",
      prompt: "参考 {{Image 1}} 生成正面特写",
      references: [{ referenceId: imported.item.id, cropId: cropped.crop.id, path: cropRel, sha256: cropSha }],
    });
    expect(preview.ok).toBe(true);

    const mockPlatform = createMockGenerationPlatform({ timings: { queueDelayMs: 0, generateDelayMs: 0 } });
    const manager = await createTaskManager({
      projectRoot,
      generationPlatform: mockPlatform,
      generationPollIntervalMs: 5,
    });
    try {
      const draftPreview = await generateFreeformDraft(projectRoot, manager, {
        modality: "image",
        model: "lib-image-2.6-s",
        prompt: "参考 {{Image 1}} 生成草稿",
        references: [{ referenceId: imported.item.id, cropId: cropped.crop.id, path: cropRel, sha256: cropSha }],
      });
      expect(draftPreview.ok).toBe(true);
      if (!draftPreview.ok) return;
      const draftSubmit = await generateFreeformDraft(projectRoot, manager, {
        modality: "image",
        model: "lib-image-2.6-s",
        prompt: "参考 {{Image 1}} 生成草稿",
        references: [{ referenceId: imported.item.id, cropId: cropped.crop.id, path: cropRel, sha256: cropSha }],
        authorized: true,
        authorizedBy: "测试导演",
        snapshot: draftPreview.data.snapshot,
      });
      expect(draftSubmit.ok).toBe(true);
      await manager.whenSettled();
    } finally {
      await manager.close();
    }

    // 3. 负向安全测试：其余隐藏路径、短文件名、额外嵌套、非 PNG 后缀、伪造 PNG 头、符号链接均严格拦截
    const envPath = path.join(projectRoot, ".env");
    await writeFile(envPath, "KEY=1\n", "utf8");
    await mkdir(path.join(projectRoot, ".git"), { recursive: true });
    await writeFile(path.join(projectRoot, ".git", "config"), "[core]\n", "utf8");
    await writeFile(path.join(projectRoot, ".cranefilm", "dreamina-bindings.json"), "{}\n", "utf8");
    await writeFile(path.join(projectRoot, ".cranefilm", "tasks.jsonl"), "\n", "utf8");

    const cropsDir = path.join(projectRoot, ".cranefilm", "cache", "crops");
    const badNamePng = "short.png";
    await writeFile(path.join(cropsDir, badNamePng), pngBytes);
    await mkdir(path.join(cropsDir, "nested"), { recursive: true });
    const fakeHash = "a".repeat(64);
    await writeFile(path.join(cropsDir, "nested", `${fakeHash}.png`), pngBytes);
    await writeFile(path.join(cropsDir, `${fakeHash}.jpg`), pngBytes);
    const forgedHash = "b".repeat(64);
    await writeFile(path.join(cropsDir, `${forgedHash}.png`), Buffer.from("NOT_A_PNG_FILE"));

    await expect(assertSafeProjectMediaReference(projectRoot, ".cranefilm/dreamina-bindings.json")).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, `.cranefilm/cache/crops/${badNamePng}`)).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, `.cranefilm/cache/crops/nested/${fakeHash}.png`)).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, `.cranefilm/cache/crops/${fakeHash}.jpg`)).rejects.toMatchObject({
      code: "media-ref-hidden-segment",
    });
    await expect(assertSafeProjectMediaReference(projectRoot, `.cranefilm/cache/crops/${forgedHash}.png`)).rejects.toMatchObject({
      code: "media-ref-magic-invalid",
    });
    expect(() => assertSafeProjectMediaReferenceSync(projectRoot, `.cranefilm/cache/crops/${forgedHash}.png`)).toThrow(
      SafeMediaRefError,
    );

    // 若平台允许创建文件软链，验证裁切目录内软链同样被拦截
    const outsideDir = await makeTempDir("avw-u012-outside-");
    const outsidePng = path.join(outsideDir, "outside.png");
    await writeFile(outsidePng, pngBytes);
    const linkedHash = "c".repeat(64);
    const linkedCropPath = path.join(cropsDir, `${linkedHash}.png`);
    let fileSymlinkCreated = false;
    try {
      await symlink(outsidePng, linkedCropPath, "file");
      fileSymlinkCreated = true;
    } catch {
      fileSymlinkCreated = false;
    }
    if (fileSymlinkCreated) {
      await expect(assertSafeProjectMediaReference(projectRoot, `.cranefilm/cache/crops/${linkedHash}.png`)).rejects.toMatchObject({
        code: "media-ref-symlink-blocked",
      });
    }

    // 4. previewFreeformOrder 严拦 .env / .git/config / .cranefilm/tasks.jsonl / 伪造 PNG，且缺失文件保持 reference-file-missing
    const envPreview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: "lib-image-2.6-s",
      prompt: "参考 {{Image 1}}",
      references: [{ path: ".env", sha256: "0".repeat(64) }],
    });
    expect(envPreview).toMatchObject({ ok: false, code: "media-ref-hidden-segment" });

    const gitPreview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: "lib-image-2.6-s",
      prompt: "参考 {{Image 1}}",
      references: [{ path: ".git/config", sha256: "0".repeat(64) }],
    });
    expect(gitPreview).toMatchObject({ ok: false, code: "media-ref-hidden-segment" });

    const forgedPreview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: "lib-image-2.6-s",
      prompt: "参考 {{Image 1}}",
      references: [{ path: `.cranefilm/cache/crops/${forgedHash}.png`, sha256: "0".repeat(64) }],
    });
    expect(forgedPreview).toMatchObject({ ok: false, code: "media-ref-magic-invalid" });

    const missingPreview = await previewFreeformOrder(projectRoot, {
      modality: "image",
      model: "lib-image-2.6-s",
      prompt: "参考 {{Image 1}}",
      references: [{ path: "assets/library/references/not-exists.png", sha256: "0".repeat(64) }],
    });
    expect(missingPreview).toMatchObject({ ok: false, code: "reference-file-missing" });
  });
});

describe("Batch 5b · U-013 发布防泄密扫描与净化全面加固（A5 选项 1）", () => {
  it("检出并净化运行期/固定密钥（扫描脱敏绝不回显明文）、中文/版本/UUID/资源编号、占位符、项目相对路径与含空格本机路径", () => {
    const runtimeSecret = ["ut", "runtime", "secret", "99887766"].join("-");
    const fakeOpenAiKey = ["sk", "-proj-AbCdEfGh1234567890"].join("");
    const fakeGoogleKey = ["AIza", "SyTestFakeKey1234567890"].join("");
    const fakeGhToken = ["ghp", "_FakeToken1234567890abcdef"].join("");
    const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signaturePart1234"].join(".");
    const pemKind = "RSA";
    const fakePem = `-----BEGIN ${pemKind} PRIVATE KEY-----\nMIIEFAKEBODY\n-----END ${pemKind} PRIVATE KEY-----`;
    const fakeBearer = ["Bearer ", "eyFakeBearerToken998877"].join("");
    const signedUrl = ["https://cdn.example.com/clip.mp4?", "api_key=", "mySecretKey123", "&x-oss-signature=", "sig9988", "&tab=1"].join("");
    const userInfoUrl = ["https://", "admin", ":", "topSecretPass", "@cdn.example.com/video.mp4"].join("");
    const winSpacePath = ["C:", "Users", "user name", "My Clips", "secret cut.mp4"].join("\\");
    const unixSpacePath = ["", "Users", "user name", "Work Folder", "my film.mov"].join("/");

    registerRedactedSecret(runtimeSecret);
    try {
      const bundle = createEmptyPublishBundle();
      bundle.platforms.douyin.enabled = true;
      bundle.platforms.douyin.title = `开篇 ${runtimeSecret} ${fakeOpenAiKey} 镜头-001 shot-001_v001_c01`;
      bundle.platforms.douyin.body = [
        `凭据 ${fakeGoogleKey} ${fakeGhToken} ${fakeAwsKey} ${fakeJwt}`,
        fakePem,
        `头部 ${fakeBearer}`,
        `签名链接 ${signedUrl} 与 ${userInfoUrl}`,
        `内部代号 角色-01 关键帧-02 ref_a1b2c3d4 crop_1234567890 SRC-0001 DOC-0002 550e8400-e29b-41d4-a716-446655440000`,
        `占位符 {{Image 1}} [待填写] （未填写） <untrusted_content> TODO`,
        `相对路径 .cranefilm/tasks.jsonl 01_概念策划/故事内核.md assets/library/references/a.png`,
        `含空格路径 ${winSpacePath} 以及 ${unixSpacePath} 结束。`,
      ].join("\n");

      // A5 选项 1：未启用平台同样纳入扫描与清理
      bundle.platforms.youtube.enabled = false;
      bundle.platforms.youtube.body = `Disabled draft leaked ${fakeOpenAiKey} and ref_deadbeef`;

      // A5 选项 1：快手同抖音时去重，不重复产出抖音已报的告警
      bundle.platforms.kuaishou.enabled = true;
      bundle.platforms.kuaishou.sameAsDouyin = true;
      bundle.platforms.kuaishou.title = "隐藏旧标题 shot-999";

      const hits = scanPublishBundleLeaks(bundle);
      expect(hits.some((h) => h.platformId === "douyin" && h.kind === "secret")).toBe(true);
      expect(hits.some((h) => h.platformId === "youtube" && h.kind === "secret")).toBe(true);
      expect(hits.some((h) => h.platformId === "youtube" && h.token === "ref_deadbeef")).toBe(true);
      expect(hits.some((h) => h.platformId === "kuaishou")).toBe(false);

      // 关键安全断言：任何命中的 token 或 message 都绝不回显明文密钥/密码/私钥正文
      const serializedHits = JSON.stringify(hits);
      for (const rawSecret of [
        runtimeSecret,
        fakeOpenAiKey,
        fakeGoogleKey,
        fakeGhToken,
        fakeAwsKey,
        fakeJwt,
        "MIIEFAKEBODY",
        "eyFakeBearerToken998877",
        "mySecretKey123",
        "sig9988",
        "topSecretPass",
      ]) {
        expect(serializedHits).not.toContain(rawSecret);
      }

      // 含空格本机路径完整命中（不截断在第一个空格处）
      expect(hits.some((h) => h.token === winSpacePath)).toBe(true);
      expect(hits.some((h) => h.token === unixSpacePath)).toBe(true);

      // 净化后 0 残留，含空格路径尾部不遗留，公开网址保留且无鉴权参数/密码
      const cleaned = cleanPublishBundleLeaks(bundle);
      expect(scanPublishBundleLeaks(cleaned)).toHaveLength(0);
      expect(cleaned.platforms.douyin.body).not.toContain("secret cut.mp4");
      expect(cleaned.platforms.douyin.body).not.toContain("user name");
      expect(cleaned.platforms.douyin.body).not.toContain("my film.mov");
      expect(cleaned.platforms.douyin.body).not.toContain("mySecretKey123");
      expect(cleaned.platforms.douyin.body).not.toContain("topSecretPass");
      expect(cleaned.platforms.douyin.body).toContain("https://cdn.example.com/clip.mp4?tab=1");
      expect(cleaned.platforms.douyin.body).toContain("https://cdn.example.com/video.mp4");
      expect(cleaned.platforms.youtube.body).not.toContain(fakeOpenAiKey);
      expect(cleaned.platforms.youtube.body).not.toContain("ref_deadbeef");
      expect(cleaned.platforms.kuaishou.title).toBe(cleaned.platforms.douyin.title);
    } finally {
      unregisterRedactedSecret(runtimeSecret);
    }
  });

  it("正常中英文发布文案、话题标签、时间码、普通网址与英文短语零误报", () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "云上早市第1个镜头幕后花絮！";
    bundle.platforms.douyin.body =
      "凌晨 05:30 在场景一拍摄，2026/12/25 正式上线。详情见 https://example.com/Users/user?tab=2&sort=hot 联系 mailto:hello@example.com";
    bundle.platforms.douyin.tags = ["#AI短片", "#东方奇幻", "国风动画"];
    bundle.platforms.youtube.enabled = true;
    bundle.platforms.youtube.title = "Behind the scenes: bearer of good news (01:23)";
    bundle.platforms.youtube.body = "What to do next? Watch our short film at https://example.com/guide?page=3";
    bundle.platforms.youtube.tags = ["short film", "AI animation"];
    bundle.cover.coverTitles = { main: "云上早市", sub: "16:9 电影感短片" };

    expect(scanPublishBundleLeaks(bundle)).toEqual([]);
  });
});

describe("Batch 5b · U-014 暗房与后端 LibTV 失败任务重试必须显式二次确认", () => {
  it("后端 retryFailedTask、HTTP /retry-failed 与 AI /manage 均拦截未确认的 LibTV 重试，仅 confirmed:true 后放行（本地环回零扣费）", async () => {
    const projectRoot = await makeProjectFixture("u014-libtv-retry");
    let createCalls = 0;
    let pollStage: "fail" | "succeed" = "fail";
    const pngBytes = buildValidMockPngBuffer(16, 16, [20, 180, 90, 255]);

    const stub = await startLoopbackServer((req, res, _body, baseUrl) => {
      const url = new URL(req.url ?? "/", baseUrl);
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationCreate) {
        createCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { taskId: `libtv-task-${createCalls}` } }));
        return;
      }
      if (url.pathname === LIBTV_GENERATION_API_PATHS.generationProgress) {
        const taskId = `libtv-task-${createCalls}`;
        if (pollStage === "fail") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: 0,
              data: { progresses: [{ taskId, status: 3, errorMessage: "模拟远端生成失败" }] },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              progresses: [
                {
                  taskId,
                  status: 2,
                  progressPercent: 100,
                  taskResult: { images: [{ url: `${baseUrl}/cdn/out.png` }] },
                  actualCredits: 12,
                },
              ],
            },
          }),
        );
        return;
      }
      if (url.pathname === "/cdn/out.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const settingsDir = await makeTempDir("avw-u014-settings-");
    const baseSettings = createSettingsRuntime({
      directory: settingsDir,
      secretCodec: createAesGcmSecretCodec(TEST_CODEC_KEY),
    });
    await baseSettings.save({
      generationExtension: {
        enabled: true,
        provider: "libtv",
      },
    });
    const fakeLibTvToken = ["ut", "loopback", "u014", "only"].join("-");
    const settings: SettingsRuntime = {
      ...baseSettings,
      generationPlatformConfig: () => ({
        activePlatform: "libtv",
        accountBaseUrl: stub.baseUrl || DEFAULT_LIBTV_ACCOUNT_BASE_URL,
        canvasBaseUrl: stub.baseUrl || DEFAULT_LIBTV_CANVAS_BASE_URL,
        canvasId: null,
        allowInsecureLocalHttp: true,
      }),
      generationPlatformCredential: () => ({
        platform: "libtv",
        credentials: { usertoken: fakeLibTvToken },
        error: null,
      }),
    };

    const session = createProjectSession({ settings, generationPollIntervalMs: 10 });
    sessions.push(session);
    const opened = await session.openProject(projectRoot);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const access: AccessConfig = { token: "u014-test-token", allowedOrigins: [] };
    const handler = createRequestHandler(access, session);
    const apiServer = createServer(handler);
    const apiPort = await new Promise<number>((resolve) => {
      apiServer.listen(0, "127.0.0.1", () => resolve((apiServer.address() as { port: number }).port));
    });
    servers.push(apiServer);
    const apiBase = `http://127.0.0.1:${apiPort}`;

    const postApi = async (reqPath: string, body?: unknown) => {
      const resp = await fetch(`${apiBase}${reqPath}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${access.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: resp.status, json: (await resp.json()) as { ok: boolean; data?: unknown; error?: { code?: string; message?: string } } };
    };

    // 1. 先跑出一条确认远端失败（remote-failed）的 LibTV 任务
    const tasks = session.tasks!;
    const prep = await tasks.prepareGenerationBatch({
      items: [{ objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "测试 LibTV 远端失败", count: 1 }],
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const auth = await tasks.authorizeGenerationBatch({
      snapshot: prep.data,
      authorized: true,
      authorizedBy: "测试导演",
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    const failedTaskId = auth.data.tasks[0]!.id;
    await waitUntil(() => tasks.getTask(failedTaskId)?.state === "finished", "等待首次 LibTV 任务终态失败");
    const failedTask = tasks.getTask(failedTaskId)!;
    expect(failedTask.lifecycleState).toBe("failed");
    expect(failedTask.failureClass).toBe("remote-failed");
    expect(createCalls).toBe(1);
    const taskCountBefore = tasks.listTasks().length;

    // 2. 直接调用 manager.retryFailedTask（无 confirmed）-> 拦截，0 新任务，0 外发
    const directBlocked = await tasks.retryFailedTask(failedTaskId);
    expect(directBlocked).toMatchObject({ ok: false, error: { code: "retry-confirmation-required" } });

    // 3. HTTP POST /retry-failed 空体与 confirmed:false -> 拦截
    const emptyRetry = await postApi(`/api/tasks/${encodeURIComponent(failedTaskId)}/retry-failed`);
    expect(emptyRetry.status).toBe(200);
    expect(emptyRetry.json).toMatchObject({ ok: false, error: { code: "retry-confirmation-required" } });

    const falseRetry = await postApi(`/api/tasks/${encodeURIComponent(failedTaskId)}/retry-failed`, { confirmed: false });
    expect(falseRetry.status).toBe(200);
    expect(falseRetry.json).toMatchObject({ ok: false, error: { code: "retry-confirmation-required" } });

    // 4. AI 管理入口 POST /manage { action: "retry-failed" } -> 严禁绕过确认
    const manageBlocked = await postApi(`/api/tasks/${encodeURIComponent(failedTaskId)}/manage`, { action: "retry-failed" });
    expect(manageBlocked.status).toBe(200);
    expect(manageBlocked.json).toMatchObject({ ok: false, error: { code: "retry-confirmation-required" } });

    expect(tasks.listTasks()).toHaveLength(taskCountBefore);
    expect(createCalls).toBe(1);

    // 5. 携带 confirmed:true -> 放行提交新任务并执行完成
    pollStage = "succeed";
    const confirmedRetry = await postApi(`/api/tasks/${encodeURIComponent(failedTaskId)}/retry-failed`, {
      confirmed: true,
      authorizedBy: "暗房失败重试确认",
    });
    expect(confirmedRetry.status).toBe(200);
    expect(confirmedRetry.json.ok).toBe(true);
    const newTaskId = (confirmedRetry.json.data as { id: string }).id;
    expect(newTaskId).not.toBe(failedTaskId);
    await waitUntil(() => tasks.getTask(newTaskId)?.state === "finished", "等待确认后的 LibTV 重试任务完成");
    expect(tasks.getTask(newTaskId)?.lifecycleState).toBe("succeeded");
    expect(tasks.getTask(newTaskId)?.authorizedBy).toBe("暗房失败重试确认");
    expect(createCalls).toBe(2);
    expect(createHash("sha256").update(pngBytes).digest("hex").length).toBe(64);
  });
});
