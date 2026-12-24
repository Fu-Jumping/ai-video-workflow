// E8 端点请求级测试 —— GET/PUT /api/sequence（桌面顺序表整表读/整表写）与 POST /api/export（导出任务）：
// 1. evaluateAccess 白名单矩阵：/api/sequence 只许 GET/HEAD/PUT；/api/export 只许 POST；
// 2. 未打开项目：三个端点统一回 not-open 结构化错误；
// 3. 顺序表 CRUD 端到端：GET 空表（零写入）→ PUT 两段含裁切 → GET 联动视图（无素材 = missing）→
//    PUT 重排/删段（整表写）→ GET 跟随；非法 PUT（分镜不属于镜头）回结构化错误且文件不变；
// 4. POST /api/export：携已确认版本触发导出任务（假剪映生成器注入），轮询到 finished；
//    空体结构化拒绝，未知字段 → 400 invalid-input，零任务落盘。
// 夹具：系统临时目录经 CLI init 生成，不写 examples 与仓库路径。
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createRequestHandler, evaluateAccess, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import { sequenceFilePath } from "../src/service/project/sequence-store.js";
import { createE8Fixture, createFakeDraftGenerator, writeVideoCandidate, type E8Fixture } from "./helpers/e8-fixture.js";

const running: Array<{ server: Server; close(): Promise<void> }> = [];
const fixtures: E8Fixture[] = [];

afterAll(() => {
  for (const item of running.reverse()) void item.close();
  for (const fixture of fixtures.reverse()) fixture.cleanup();
});

async function listenHandler(handler: (req: unknown, res: unknown) => void): Promise<{ base: string; close(): Promise<void> }> {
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
  return { base: `http://127.0.0.1:${port}`, close };
}

interface EndpointEnv {
  projectRoot: string;
  session: ProjectSession;
  base: string;
  token: string;
}

async function setupEndpoint(): Promise<EndpointEnv> {
  const fixture = await createE8Fixture("e8-endpoint");
  fixtures.push(fixture);
  const fakeDraft = createFakeDraftGenerator();
  const session = createProjectSession({ env: {}, exportDraftGenerator: fakeDraft.generator });
  const config: AccessConfig = { token: `token-e8-${Math.random().toString(36).slice(2, 8)}`, allowedOrigins: [] };
  const { base } = await listenHandler((req, res) => createRequestHandler(config, session)(req as never, res as never));
  const opened = await fetch(`${base}/api/project/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ path: fixture.projectRoot }),
  });
  expect(opened.status).toBe(200);
  expect(((await opened.json()) as { ok?: boolean }).ok).toBe(true);
  return { projectRoot: fixture.projectRoot, session, base, token: config.token };
}

describe("E8 访问矩阵：方法白名单与鉴权", () => {
  const config: AccessConfig = { token: "t", allowedOrigins: [] };

  it("/api/sequence 只许 GET/HEAD/PUT，POST 405、DELETE 405", () => {
    expect(evaluateAccess({ method: "GET", path: "/api/sequence", origin: null, authorization: "Bearer t" }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "HEAD", path: "/api/sequence", origin: null, authorization: "Bearer t" }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "PUT", path: "/api/sequence", origin: null, authorization: "Bearer t" }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "POST", path: "/api/sequence", origin: null, authorization: "Bearer t" }, config)).toEqual({
      allowed: false,
      status: 405,
      reason: "method not allowed",
    });
    expect(evaluateAccess({ method: "DELETE", path: "/api/sequence", origin: null, authorization: "Bearer t" }, config)).toEqual({
      allowed: false,
      status: 405,
      reason: "method not allowed",
    });
  });

  it("/api/export 只许 POST，GET 405", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/export", origin: null, authorization: "Bearer t" }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "GET", path: "/api/export", origin: null, authorization: "Bearer t" }, config)).toEqual({
      allowed: false,
      status: 405,
      reason: "method not allowed",
    });
  });

  it("无令牌：401（先于方法判定）", () => {
    expect(evaluateAccess({ method: "PUT", path: "/api/sequence", origin: null, authorization: null }, config)).toEqual({
      allowed: false,
      status: 401,
      reason: "missing or invalid startup token",
    });
  });
});

describe("E8 顺序表端点：整表读/整表写（HTTP）", () => {
  it("未打开项目：GET/PUT /api/sequence 与 POST /api/export 一律 not-open", async () => {
    const session = createProjectSession({ env: {} });
    const config: AccessConfig = { token: "t", allowedOrigins: [] };
    const { base, close } = await listenHandler((req, res) => createRequestHandler(config, session)(req as never, res as never));
    const auth = { authorization: "Bearer t", "content-type": "application/json" };
    const got = await (await fetch(`${base}/api/sequence`, { headers: auth })).json();
    expect(got).toMatchObject({ ok: false, error: { code: "not-open" } });
    const put = await (await fetch(`${base}/api/sequence`, { method: "PUT", headers: auth, body: JSON.stringify({ segments: [] }) })).json();
    expect(put).toMatchObject({ ok: false, error: { code: "not-open" } });
    const exported = await (await fetch(`${base}/api/export`, { method: "POST", headers: auth, body: "{}" })).json();
    expect(exported).toMatchObject({ ok: false, error: { code: "not-open" } });
    await close();
  });

  it("CRUD 全链：空表 GET → PUT 两段 → 联动视图 → 整表重排删段 → 非法 PUT 不落盘", async () => {
    const env = await setupEndpoint();
    const auth = { authorization: `Bearer ${env.token}`, "content-type": "application/json" };

    // 空表：文件不产生（零写入纪律）。
    const empty = (await (await fetch(`${env.base}/api/sequence`, { headers: auth })).json()) as {
      ok: boolean;
      data: { fileExists: boolean; segments: unknown[] };
    };
    expect(empty.ok).toBe(true);
    expect(empty.data.fileExists).toBe(false);
    expect(empty.data.segments).toEqual([]);
    expect(existsSync(sequenceFilePath(env.projectRoot))).toBe(false);

    // 整表写：两段（002 裁 1–3 秒在前，001 在后）。
    const put = (await (
      await fetch(`${env.base}/api/sequence`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ segments: [
          { shotId: "shot-002", storyboardIds: ["storyboard-01"], trimStartSeconds: 1, trimEndSeconds: 3 },
          { shotId: "shot-001", storyboardIds: ["storyboard-01"] },
        ] }),
      })
    ).json()) as { ok: boolean; data: { fileExists: boolean; segments: Array<{ order: number; shotId: string; trimEndSeconds: number | null; selection: { status: string } }> } };
    expect(put.ok).toBe(true);
    expect(put.data.fileExists).toBe(true);
    expect(put.data.segments.map((segment) => segment.shotId)).toEqual(["shot-002", "shot-001"]);
    expect(put.data.segments[0]?.trimEndSeconds).toBe(3);
    // 无素材记录 → 联动三态 missing。
    expect(put.data.segments.every((segment) => segment.selection.status === "missing")).toBe(true);

    // 落一个已审候选后：GET 立刻联动（不重写顺序表文件）。
    await writeVideoCandidate(env.projectRoot, "镜头-001", { version: 1, seconds: 4, reviewStatus: "accepted" });
    const afterMedia = (await (await fetch(`${env.base}/api/sequence`, { headers: auth })).json()) as {
      ok: boolean;
      data: { segments: Array<{ shotId: string; selection: { status: string; fileName: string | null; durationSeconds: number | null } }> };
    };
    expect(afterMedia.data.segments[1]?.selection.status).toBe("accepted");
    expect(afterMedia.data.segments[1]?.selection.fileName).toBe("镜头-001_v001_c01.mp4");
    expect(afterMedia.data.segments[1]?.selection.durationSeconds).toBe(4);

    // 整表写 = 增删/排序/裁切一次完成：只剩 001，裁 0.5–2 秒。
    const rewrite = (await (
      await fetch(`${env.base}/api/sequence`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ segments: [{ shotId: "shot-001", storyboardIds: [], trimStartSeconds: 0.5, trimEndSeconds: 2 }] }),
      })
    ).json()) as { ok: boolean; data: { segments: Array<{ shotId: string; trimStartSeconds: number; selection: { effectiveSeconds: number | null } }> } };
    expect(rewrite.ok).toBe(true);
    expect(rewrite.data.segments).toHaveLength(1);
    expect(rewrite.data.segments[0]?.selection.effectiveSeconds).toBe(1.5);

    // 非法整表（分镜不属于镜头）：结构化错误，文件保持上一次合法内容。
    const before = readFileSync(sequenceFilePath(env.projectRoot), "utf8");
    const invalid = (await (
      await fetch(`${env.base}/api/sequence`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ segments: [{ shotId: "shot-001", storyboardIds: ["storyboard-99"] }] }),
      })
    ).json()) as { ok: boolean; error: { code: string; message: string } };
    expect(invalid.ok).toBe(false);
    expect(invalid.error.code).toBe("sequence-unknown-storyboard");
    expect(readFileSync(sequenceFilePath(env.projectRoot), "utf8")).toBe(before);
  }, 60000);
});

describe("E8 导出端点：POST /api/export 触发任务（HTTP）", () => {
  it("携确认版本触发 → 任务可见 → finished 回执带产物路径；素材包落盘", async () => {
    const env = await setupEndpoint();
    const auth = { authorization: `Bearer ${env.token}`, "content-type": "application/json" };

    // 先写顺序表与素材（直接走存储层，端点行为另有专测）。
    const put = await fetch(`${env.base}/api/sequence`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ segments: [{ shotId: "shot-001", storyboardIds: [] }] }),
    });
    const confirmed = (await put.json()) as { ok: boolean; data: { sequenceFingerprint: string } };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.data.sequenceFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    await writeVideoCandidate(env.projectRoot, "镜头-001", { version: 1, seconds: 3, reviewStatus: "accepted" });

    const submitted = (await (await fetch(`${env.base}/api/export`, { method: "POST", headers: auth, body: JSON.stringify({ sequenceFingerprint: confirmed.data.sequenceFingerprint }) })).json()) as {
      ok: boolean;
      data: { id: string; type: string; state: string; stages: Array<{ name: string }> };
    };
    expect(submitted.ok).toBe(true);
    expect(submitted.data.type).toBe("export");
    expect(["queued", "running", "finished"]).toContain(submitted.data.state);

    // 轮询单任务到终态。
    let task = null as unknown as { ok: boolean; data: { state: string; result: { ok: boolean; data: { exportDir: string; manifestPath: string; sequenceFingerprint: string } } } };
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = (await (await fetch(`${env.base}/api/tasks/${submitted.data.id}`, { headers: auth })).json()) as typeof task;
      task = response;
      if (task.data.state === "finished") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(task.data.state).toBe("finished");
    expect(task.data.result.ok).toBe(true);
    expect(task.data.result.data.sequenceFingerprint).toBe(confirmed.data.sequenceFingerprint);
    expect(existsSync(task.data.result.data.manifestPath)).toBe(true);
    expect(existsSync(path.join(task.data.result.data.exportDir, "01_粗剪顺序说明.md"))).toBe(true);

    // 任务清单端点能看到 export 行。
    const tasks = (await (await fetch(`${env.base}/api/tasks`, { headers: auth })).json()) as {
      ok: boolean;
      data: { tasks: Array<{ id: string; type: string }> };
    };
    expect(tasks.data.tasks.some((item) => item.id === submitted.data.id && item.type === "export")).toBe(true);
  }, 60000);

  it("空体缺确认版本结构化拒绝；未知字段 400 invalid-input，不建任务、不落任务记录", async () => {
    const env = await setupEndpoint();
    const auth = { authorization: `Bearer ${env.token}`, "content-type": "application/json" };
    const recordPath = path.join(env.projectRoot, ".cranefilm", "tasks.jsonl");
    const recordBefore = existsSync(recordPath) ? readFileSync(recordPath, "utf8") : "";
    const noVersion = await fetch(`${env.base}/api/export`, { method: "POST", headers: auth, body: "{}" });
    expect(await noVersion.json()).toMatchObject({ ok: false, error: { code: "export-sequence-version-required" } });
    const response = await fetch(`${env.base}/api/export`, { method: "POST", headers: auth, body: JSON.stringify({ foo: 1 }) });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("invalid-input");
    expect(existsSync(recordPath) ? readFileSync(recordPath, "utf8") : "").toBe(recordBefore);
  }, 60000);
});
