// E2 端点请求级测试 —— 四个任务端点（触发体检 / 任务列表 / 单任务 / 取消）与路径方法白名单：
// 1. evaluateAccess 白名单矩阵：纯函数直测（与 E1 同模式）；
// 2. 端点行为：createRequestHandler 挂真实临时 server 用 fetch 驱动——未打开项目 → 结构化 not-open；
//    触发 → 轮询单任务到 finished → 列表可见；取消完结任务 → not-cancellable；未知 id → task-not-found；
//    体检执行期间 GET 只读端点照常响应（任务与既有请求处理互不阻塞）；
// 3. 夹具：系统临时目录经 CLI init 生成；体检按 Q6 合同会往项目里写 桌面智能体/任务记录.jsonl，
//    零写入断言相应豁免该文件、且该目录里不得出现别的文件。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, evaluateAccess, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";
import type { TaskView } from "../src/service/tasks/types.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

/* ---------------- 临时 server 辅助（E1 同款关闭语义） ---------------- */

const running: Array<{ server: Server; close(): Promise<void> }> = [];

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

/* ---------------- 目录指纹（E1 同款；豁免 桌面智能体/ 由断言处单独处理） ---------------- */

function fingerprintTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const stat = statSync(full);
      const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
      out.set(path.relative(root, full).split(path.sep).join("/"), String(stat.size) + ":" + String(stat.mtimeMs) + ":" + sha256);
    }
  };
  walk(root);
  return out;
}

function withoutTaskRecord(fingerprint: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of fingerprint) {
    if (key === ".cranefilm/tasks.jsonl" || key === ".cranefilm/tasks.md" || key === ".cranefilm/project.lock") continue;
    out.set(key, value);
  }
  return out;
}

/* ---------------- 白名单矩阵 ---------------- */

describe("evaluateAccess 方法白名单矩阵（任务端点）", () => {
  const token = "token-e2";
  const config: AccessConfig = { token, allowedOrigins: ["http://127.0.0.1:12345"] };

  it("/api/health-check 只许 POST：GET/DELETE → 405；POST 合法令牌放行", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/health-check", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "GET", path: "/api/health-check", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "DELETE", path: "/api/health-check", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
  });

  it("/api/tasks 只许 GET/HEAD；/api/tasks/<id> 前缀同样只许 GET/HEAD", () => {
    for (const path of ["/api/tasks", "/api/tasks/abc123"]) {
      expect(evaluateAccess({ method: "GET", path, origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
      expect(evaluateAccess({ method: "HEAD", path, origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
      expect(evaluateAccess({ method: "POST", path, origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
      expect(evaluateAccess({ method: "DELETE", path, origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    }
  });

  it("/api/tasks/<id>/cancel 只许 POST；GET → 405", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/tasks/abc123/cancel", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "GET", path: "/api/tasks/abc123/cancel", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
  });

  it("鉴权先于方法判定：任务端点无令牌一律 401；非法 Origin 403；/api/tasks/（空 id）回落默认放行由处理器 404", () => {
    for (const path of ["/api/health-check", "/api/tasks", "/api/tasks/abc123", "/api/tasks/abc123/cancel"]) {
      expect(evaluateAccess({ method: "GET", path, origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
      expect(evaluateAccess({ method: "GET", path, origin: "http://evil.example", authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 403 });
    }
    expect(evaluateAccess({ method: "GET", path: "/api/tasks/", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
  });
});

/* ---------------- 端点请求级 ---------------- */

let fixture: HealthCheckFixture;
let projectRoot = "";
let fingerprintBefore = new Map<string, string>();
let session: ProjectSession | null = null;
let base = "";
let token = "";

beforeAll(async () => {
  fixture = await createHealthCheckFixture("task-endpoints");
  projectRoot = fixture.projectRoot;
  fingerprintBefore = fingerprintTree(projectRoot);

  session = createProjectSession();
  const config: AccessConfig = { token: "token-task-endpoints", allowedOrigins: [] };
  token = config.token;
  const { base: urlBase } = await listenHandler((req, res) => createRequestHandler(config, session as ProjectSession)(req as never, res as never));
  base = urlBase;

  const opened = await fetch(`${base}/api/project/open`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ path: projectRoot }) });
  expect(((await opened.json()) as { ok: boolean }).ok).toBe(true);
}, 60000);

afterAll(async () => {
  for (const service of running.splice(0)) await service.close();
  fixture?.cleanup();
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function fetchTask(id: string): Promise<{ ok: boolean; data?: TaskView; error?: { code: string; message: string } }> {
  const response = await fetch(`${base}/api/tasks/${encodeURIComponent(id)}`, { headers: auth() });
  return (await response.json()) as { ok: boolean; data?: TaskView; error?: { code: string; message: string } };
}

async function waitFinished(id: string): Promise<TaskView> {
  const start = Date.now();
  for (;;) {
    const body = await fetchTask(id);
    if (body.ok && body.data?.state === "finished" && body.data.result !== undefined) return body.data;
    if (Date.now() - start > 20000) throw new Error(`等待任务完结超时：${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("未打开项目：任务端点统一 not-open", () => {
  it("四个端点在无项目会话时都返回 200 + ok:false + not-open", async () => {
    const freshSession = createProjectSession();
    const freshConfig: AccessConfig = { token: "token-fresh-e2", allowedOrigins: [] };
    const { base: freshBase, close } = await listenHandler((req, res) => createRequestHandler(freshConfig, freshSession)(req as never, res as never));
    const headers = { authorization: "Bearer token-fresh-e2" };
    const check = await fetch(`${freshBase}/api/health-check`, { method: "POST", headers });
    expect(await check.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    const list = await fetch(`${freshBase}/api/tasks`, { headers });
    expect(await list.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    const single = await fetch(`${freshBase}/api/tasks/some-id`, { headers });
    expect(await single.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    const cancel = await fetch(`${freshBase}/api/tasks/some-id/cancel`, { method: "POST", headers });
    expect(await cancel.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    await close();
  });
});

describe("POST /api/health-check 请求级", () => {
  it("入参纪律：空体与 {} 放行；非对象/非空对象 → 400 invalid-input", async () => {
    const empty = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth() });
    expect(empty.status).toBe(200);
    const emptyBody = (await empty.json()) as { ok: boolean; data?: TaskView };
    expect(emptyBody.ok).toBe(true);
    // 触发成功后立刻请求取消（真实体检在阶段边界生效），并等它彻底完结，腾出并发位给后续用例。
    if (emptyBody.data) await fetch(`${base}/api/tasks/${emptyBody.data.id}/cancel`, { method: "POST", headers: auth() });
    await pollAllFinished();

    const braces = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth(), body: "{}" });
    expect(braces.status).toBe(200);
    const bracesBody = (await braces.json()) as { ok: boolean; data?: TaskView };
    expect(bracesBody.ok).toBe(true);
    if (bracesBody.data) await fetch(`${base}/api/tasks/${bracesBody.data.id}/cancel`, { method: "POST", headers: auth() });
    await pollAllFinished();

    const junk = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth(), body: "not-json" });
    expect(junk.status).toBe(400);
    expect(await junk.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });

    const extra = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth(), body: JSON.stringify({ path: 1 }) });
    expect(extra.status).toBe(400);
    expect(await extra.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("触发后任务入队，执行期间既有只读端点照常响应（互不阻塞），完结后产出体检汇总", async () => {
    const submitted = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth() });
    expect(submitted.status).toBe(200);
    const submittedBody = (await submitted.json()) as { ok: boolean; data?: TaskView };
    expect(submittedBody.ok).toBe(true);
    const task = submittedBody.data!;
    expect(["queued", "running"]).toContain(task.state);
    expect(task.type).toBe("health-check");

    // 任务执行中：既有只读端点与任务互不阻塞。
    const during = await fetch(`${base}/api/project/overview`, { headers: auth() });
    expect(during.status).toBe(200);
    expect(((await during.json()) as { ok: boolean }).ok).toBe(true);

    const finished = await waitFinished(task.id);
    expect(finished.state).toBe("finished");
    expect(finished.stages.every((stage) => stage.status === "done")).toBe(true);
    const summary = finished.result as { ok: true; data: Record<string, unknown> };
    expect(summary.ok).toBe(true);
    expect(summary.data.projectName).toBe("task-endpoints-fixture");
    expect(summary.data.affectedShots).toEqual([]);

    // 任务列表可见；完结任务再取消 → not-cancellable；未知 id → task-not-found。
    const list = await fetch(`${base}/api/tasks`, { headers: auth() });
    const listBody = (await list.json()) as { ok: boolean; data?: { tasks: TaskView[] } };
    expect(listBody.ok).toBe(true);
    expect(listBody.data?.tasks.map((item) => item.id)).toContain(task.id);

    const recancel = await fetch(`${base}/api/tasks/${task.id}/cancel`, { method: "POST", headers: auth() });
    expect(await recancel.json()).toMatchObject({ ok: false, error: { code: "not-cancellable" } });

    const missing = await fetch(`${base}/api/tasks/no-such-task`, { headers: auth() });
    expect(await missing.json()).toMatchObject({ ok: false, error: { code: "task-not-found" } });
    const cancelMissing = await fetch(`${base}/api/tasks/no-such-task/cancel`, { method: "POST", headers: auth() });
    expect(await cancelMissing.json()).toMatchObject({ ok: false, error: { code: "task-not-found" } });
  });

  it("并发去重：一次体检未完结时再触发 → health-check-in-progress（200 + ok:false）", async () => {
    const first = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth() });
    const firstBody = (await first.json()) as { ok: boolean; data?: TaskView };
    expect(firstBody.ok).toBe(true);
    const second = await fetch(`${base}/api/health-check`, { method: "POST", headers: auth() });
    expect(await second.json()).toMatchObject({ ok: false, error: { code: "health-check-in-progress" } });
    await waitFinished(firstBody.data!.id);
  });

  it("重开同一项目：任务记录重放重建索引，历史任务在 GET /api/tasks 里可见", async () => {
    const before = await fetch(`${base}/api/tasks`, { headers: auth() });
    const beforeBody = (await before.json()) as { ok: boolean; data?: { tasks: TaskView[] } };
    expect(beforeBody.data?.tasks.length).toBeGreaterThan(0);

    const reopened = await fetch(`${base}/api/project/open`, { method: "POST", headers: auth(), body: JSON.stringify({ path: projectRoot }) });
    expect(((await reopened.json()) as { ok: boolean }).ok).toBe(true);

    const after = await fetch(`${base}/api/tasks`, { headers: auth() });
    const afterBody = (await after.json()) as { ok: boolean; data?: { tasks: TaskView[] } };
    expect(afterBody.ok).toBe(true);
    expect(afterBody.data?.tasks.map((task) => task.id)).toEqual(beforeBody.data?.tasks.map((task) => task.id));
    // 全部为终态（本会话只做过完结/取消的任务；重放不产生新的 interrupted 标记）。
    expect(afterBody.data?.tasks.every((task) => task.state === "finished")).toBe(true);
  });

  it("触发后只写任务机器记录和只读投影，其他项目文件全部原样", async () => {
    expect(withoutTaskRecord(fingerprintTree(projectRoot))).toEqual(withoutTaskRecord(fingerprintBefore));
    const taskDir = path.join(projectRoot, ".cranefilm");
    expect(existsSync(taskDir)).toBe(true);
    expect(readdirSync(taskDir).sort()).toEqual(["project.lock", "review-baseline", "tasks.jsonl", "tasks.md"].sort());
    expect(readFileSync(path.join(taskDir, "tasks.md"), "utf8")).toContain("机器文件是唯一事实源");
  });
});

/** 等当前项目没有任何未完结任务（经 HTTP 列表观察；被取消的任务也会在阶段边界落终态）。 */
async function pollAllFinished(): Promise<void> {
  const start = Date.now();
  for (;;) {
    const list = await fetch(`${base}/api/tasks`, { headers: auth() });
    const body = (await list.json()) as { ok: boolean; data?: { tasks: TaskView[] } };
    const pending = (body.data?.tasks ?? []).filter((task) => task.state !== "finished");
    if (pending.length === 0) return;
    if (Date.now() - start > 20000) throw new Error("等待任务队列清空超时");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
