// V6 精简设置端点请求级测试 —— GET|PUT /api/settings、写入档位、主题、外部 FFmpeg、默认工作区与已下线设置路由拒绝：
// 1. 访问矩阵：/api/settings 只许 GET/HEAD/PUT，仍需 Bearer 启动令牌；
// 2. 默认值：审批档 / dark / externalFfmpegPath=null / defaultWorkspaceDir=null / 落盘状态（不回传绝对路径）；
// 3. 保存 writeMode + themeMode + externalFfmpegPath + defaultWorkspaceDir 后回读一致；
// 4. 非法 JSON、未知字段、非法控制字符、旧 LLM/LibTV 键被 400 拒绝，且盘上不落半份配置；
// 5. 已移除的 /api/settings/api-key、/custom-providers、/test-connection、/generation-platform/* 返回 404/405；
// 6. 损坏 settings.json → 回落默认值并给出提示，随后 PUT 可覆盖；
// 7. 并发有序写与重启恢复。
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createRequestHandler, evaluateAccess, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import type { SettingsRuntime } from "../src/service/settings/types.js";

const running: Array<{ server: Server; close(): Promise<void> }> = [];
const temporaryRoots: string[] = [];

afterAll(async () => {
  for (const item of running.reverse()) await item.close();
  await Promise.all(temporaryRoots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "avw-settings-endpoint-"));
  temporaryRoots.push(directory);
  return directory;
}

async function listenHandler(handler: (req: unknown, res: unknown) => void): Promise<{ base: string }> {
  const server = createServer(handler as never);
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
  running.push({ server, close });
  return { base: `http://127.0.0.1:${port}` };
}

interface EndpointEnv {
  session: ProjectSession;
  settings: SettingsRuntime;
  directory: string;
  base: string;
  headers: { authorization: string; "content-type": string };
}

async function setupEndpoint(options?: {
  directory?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<EndpointEnv> {
  const directory = options?.directory ?? (await temporaryDirectory());
  const settings = createSettingsRuntime({
    directory,
    env: options?.env ?? {},
  });
  const session = createProjectSession({ env: {}, settings });
  const config: AccessConfig = { token: "token-settings-endpoint", allowedOrigins: [] };
  const { base } = await listenHandler((req, res) => createRequestHandler(config, session)(req as never, res as never));
  return {
    session,
    settings,
    directory,
    base,
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
  };
}

type Json = Record<string, unknown>;

async function getSettings(env: EndpointEnv): Promise<Json> {
  const response = await fetch(`${env.base}/api/settings`, { headers: env.headers });
  expect(response.status).toBe(200);
  return (await response.json()) as Json;
}

async function putSettings(env: EndpointEnv, body: unknown): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${env.base}/api/settings`, {
    method: "PUT",
    headers: env.headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Json };
}

describe("设置端点访问矩阵", () => {
  const config: AccessConfig = { token: "t", allowedOrigins: [] };

  it("/api/settings 只许 GET/HEAD/PUT，其它方法 405", () => {
    for (const method of ["GET", "HEAD", "PUT"]) {
      expect(evaluateAccess({ method, path: "/api/settings", origin: null, authorization: "Bearer t" }, config)).toEqual({ allowed: true });
    }
    for (const method of ["POST", "DELETE"]) {
      expect(evaluateAccess({ method, path: "/api/settings", origin: null, authorization: "Bearer t" }, config)).toEqual({
        allowed: false,
        status: 405,
        reason: "method not allowed",
      });
    }
  });

  it("鉴权语义不变：缺令牌一律 401（先于方法判定）", () => {
    expect(evaluateAccess({ method: "GET", path: "/api/settings", origin: null, authorization: null }, config)).toEqual({
      allowed: false,
      status: 401,
      reason: "missing or invalid startup token",
    });
    expect(evaluateAccess({ method: "PUT", path: "/api/settings", origin: null, authorization: "Bearer wrong" }, config)).toEqual({
      allowed: false,
      status: 401,
      reason: "missing or invalid startup token",
    });
  });

  it("HTTP 层同样拒绝无令牌请求", async () => {
    const env = await setupEndpoint();
    const response = await fetch(`${env.base}/api/settings`);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  it("已移除的 LLM 密钥/连接测试/生图平台设置端点返回 404 或 405", async () => {
    const env = await setupEndpoint();
    for (const [method, routePath] of [
      ["PUT", "/api/settings/api-key"],
      ["PUT", "/api/settings/custom-providers"],
      ["POST", "/api/settings/test-connection"],
      ["PUT", "/api/settings/generation-platform/secret"],
      ["DELETE", "/api/settings/generation-platform/secret"],
      ["POST", "/api/settings/generation-platform/test-connection"],
    ] as const) {
      const response = await fetch(`${env.base}${routePath}`, {
        method,
        headers: env.headers,
        body: "{}",
      });
      expect([404, 405]).toContain(response.status);
    }
  });
});

describe("GET /api/settings 默认值", () => {
  it("审批档、dark 主题、空外部 FFmpeg 与默认工作区目录，并如实标注落盘状态（不回传绝对路径）", async () => {
    const env = await setupEndpoint();
    const body = await getSettings(env);
    expect(body.ok).toBe(true);
    const view = body.data as Json;
    expect(view.writeMode).toMatchObject({ value: "approval", source: "default" });
    expect(view.themeMode).toBe("dark");
    expect(view.externalFfmpegPath).toBeNull();
    expect(view.defaultWorkspaceDir).toBeNull();
    expect(view.storage).toEqual({ persistent: true });
    // 哨兵：本次注入的唯一临时绝对路径不得出现在任何序列化响应里。
    expect(JSON.stringify(body)).not.toContain(env.directory);
  });
});

describe("PUT /api/settings 保存与回读", () => {
  it("保存 writeMode + themeMode + externalFfmpegPath + defaultWorkspaceDir 后 GET 回读一致", async () => {
    const env = await setupEndpoint();
    const saved = await putSettings(env, {
      writeMode: "direct",
      themeMode: "light",
      externalFfmpegPath: "/usr/local/bin/ffmpeg",
      defaultWorkspaceDir: "/tmp/avw-projects",
    });
    expect(saved.status).toBe(200);
    expect(saved.json.ok).toBe(true);

    const view = (await getSettings(env)).data as Json;
    expect(view.writeMode).toMatchObject({ value: "direct", source: "settings" });
    expect(view.themeMode).toBe("light");
    expect(view.externalFfmpegPath).toBe("/usr/local/bin/ffmpeg");
    expect(view.defaultWorkspaceDir).toBe("/tmp/avw-projects");
    expect(view.savedAt).not.toBeNull();
    // 会话侧动态生效：档位 getter 立即反映设置页保存值（不需要重启服务）。
    expect(env.session.writeMode).toBe("direct");
    expect(env.session.writeModeInfo).toMatchObject({ mode: "direct", source: "settings" });
    // 旧的档位端点形状不变（mode + source + envVar）。
    const legacy = (await (await fetch(`${env.base}/api/settings/write-mode`, { headers: env.headers })).json()) as Json;
    expect(legacy).toMatchObject({ ok: true, data: { mode: "direct", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" } });

    // 可显式清空 externalFfmpegPath 与 defaultWorkspaceDir
    const cleared = await putSettings(env, { externalFfmpegPath: null, defaultWorkspaceDir: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json.data).toMatchObject({ externalFfmpegPath: null, defaultWorkspaceDir: null });
  });

  it("非法 JSON、未知字段、旧版 ai/generationConcurrency 字段与控制字符都被 400 拒绝且不写盘", async () => {
    const env = await setupEndpoint();
    const bad = await fetch(`${env.base}/api/settings`, { method: "PUT", headers: env.headers, body: "{ not json" });
    expect(bad.status).toBe(400);

    for (const invalidBody of [
      { unknownField: true },
      { ai: { provider: "deepseek" } },
      { generationConcurrency: 4 },
      { defaultWorkspaceDir: "bad\u0000path" },
      { externalFfmpegPath: "bad\npath" },
    ]) {
      const outcome = await putSettings(env, invalidBody);
      expect(outcome.status).toBe(400);
      expect(outcome.json).toMatchObject({ ok: false, error: { code: "settings-invalid" } });
    }
    expect(existsSync(path.join(env.directory, SETTINGS_FILE_NAME))).toBe(false);
  });
});

describe("损坏配置、历史迁移与重启恢复", () => {
  it("损坏 settings.json → GET 回落默认值并阻断静默 PUT，确认 resetCorrupt 后备份并覆盖", async () => {
    const directory = await temporaryDirectory();
    await writeFile(path.join(directory, SETTINGS_FILE_NAME), "{ not json", "utf8");
    const env = await setupEndpoint({ directory });
    const view = (await getSettings(env)).data as Json;
    expect(view.themeMode).toBe("dark");
    expect((view.notes as string[]).join(" ")).toContain("回落");

    const blocked = await putSettings(env, { themeMode: "system", writeMode: "direct" });
    expect(blocked.status).toBe(200);
    expect(blocked.json).toMatchObject({ ok: false, error: { code: "settings-corrupt" } });
    expect(await readFile(path.join(directory, SETTINGS_FILE_NAME), "utf8")).toBe("{ not json");

    const saved = await putSettings(env, { themeMode: "system", writeMode: "direct", resetCorrupt: true });
    expect(saved.status).toBe(200);
    expect(saved.json.ok).toBe(true);
    const files = await readdir(directory);
    const backup = files.find((name) => name.startsWith(`${SETTINGS_FILE_NAME}.corrupt-`) && name.endsWith(".bak"));
    expect(backup).toBeDefined();
    expect(await readFile(path.join(directory, backup!), "utf8")).toBe("{ not json");

    const reread = (await getSettings(env)).data as Json;
    expect(reread.themeMode).toBe("system");
    expect(reread.writeMode).toMatchObject({ value: "direct", source: "settings" });
    expect((reread.notes as string[]).join(" ")).not.toContain("回落");
  });

  it("旧版 V5 settings.json 含 ai/generationConcurrency/generationPlatform 时读盘容错不崩溃", async () => {
    const directory = await temporaryDirectory();
    await writeFile(
      path.join(directory, SETTINGS_FILE_NAME),
      JSON.stringify({
        version: 3,
        ai: { provider: "deepseek", model: "deepseek-chat" },
        generationConcurrency: 4,
        writeMode: "direct",
        themeMode: "light",
        generationPlatform: { activePlatform: "libtv" },
      }),
      "utf8",
    );
    const env = await setupEndpoint({ directory });
    const view = (await getSettings(env)).data as Json;
    expect(view.writeMode).toMatchObject({ value: "direct", source: "settings" });
    expect(view.themeMode).toBe("light");
    expect((view.notes as string[]).join(" ")).not.toContain("回落");
  });

  it("重启恢复：同一目录新会话仍读到配置", async () => {
    const first = await setupEndpoint();
    await putSettings(first, {
      writeMode: "direct",
      themeMode: "light",
      defaultWorkspaceDir: "/tmp/projects",
    });
    await Promise.all(running.splice(0).map((item) => item.close()));

    const second = await setupEndpoint({ directory: first.directory });
    const view = (await getSettings(second)).data as Json;
    expect(view.writeMode).toMatchObject({ value: "direct", source: "settings" });
    expect(view.themeMode).toBe("light");
    expect(view.defaultWorkspaceDir).toBe("/tmp/projects");
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error("等待请求到达超时"));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

describe("设置写请求 · 最后一次有效编辑必须最终落盘", () => {
  it("旧请求后执行也不把最后编辑写回去（重新读取 + 重启恢复一致）", async () => {
    const directory = await temporaryDirectory();
    const real = createSettingsRuntime({ directory, env: {} });
    const gate = deferred<void>();
    let enteredCount = 0;
    const holdFirst = async (): Promise<void> => {
      enteredCount += 1;
      if (enteredCount === 1) await gate.promise;
    };
    const settings: SettingsRuntime = {
      ...real,
      save: async (input) => {
        await holdFirst();
        return real.save(input);
      },
    };
    const session = createProjectSession({ env: {}, settings });
    const config: AccessConfig = { token: "token-settings-ordered", allowedOrigins: [] };
    let arrivalsCount = 0;
    const { base } = await listenHandler((req, res) => {
      const request = req as { method?: string; url?: string };
      if (request.method === "PUT" && request.url === "/api/settings") arrivalsCount += 1;
      createRequestHandler(config, session)(req as never, res as never);
    });
    const env: EndpointEnv = {
      session,
      settings,
      directory,
      base,
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    };

    const first = putSettings(env, { writeMode: "approval", themeMode: "dark" });
    await waitForCondition(() => arrivalsCount >= 1 && enteredCount >= 1);
    const second = putSettings(env, { writeMode: "direct", themeMode: "light" });
    await waitForCondition(() => arrivalsCount >= 2);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.json.ok).toBe(true);
    expect(b.json.ok).toBe(true);

    const view = (await getSettings(env)).data as Json;
    expect(view.themeMode).toBe("light");
    expect(view.writeMode).toMatchObject({ value: "direct" });

    const restarted = await setupEndpoint({ directory });
    const after = (await getSettings(restarted)).data as Json;
    expect(after.themeMode).toBe("light");
    expect(after.writeMode).toMatchObject({ value: "direct" });
  });
});
