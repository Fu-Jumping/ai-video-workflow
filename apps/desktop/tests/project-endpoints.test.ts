// E1 端点请求级测试 —— 覆盖四个新 HTTP 端点与路径方法白名单（评审 R4 的覆盖缺口）：
// 1. evaluateAccess 白名单矩阵：纯函数直测（与 service.test.ts 拒绝矩阵同模式）；
// 2. 端点行为：把 createRequestHandler 挂到真实临时 server 上用 fetch 驱动（覆盖请求体解析、
//    鉴权、方法、结构化错误与 404 兜底的完整链路），并用 session.tools 的工具执行结果
//    证明 GET 只读端点与工具返回完全同形；
// 3. 夹具：系统临时目录手写最小项目（不写 examples/ 与仓库路径），末尾目录指纹硬断言零写入。
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, evaluateAccess, type AccessConfig } from "../src/service/main.js";
import { createProjectSession, type ProjectSession } from "../src/service/project/session.js";

/* ---------------- 临时 server 辅助（RunningService 同款关闭语义） ---------------- */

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

/* ---------------- 纯同步递归复制/删除/指纹（node:fs 的递归 cp/rm 在本机 vitest worker 中会崩进程） ---------------- */

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dst);
    else copyFileSync(src, dst);
  }
}

function rmTree(target: string): void {
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) rmTree(full);
    else unlinkSync(full);
  }
  rmdirSync(target);
}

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

/* ---------------- 手写最小项目夹具（project.config.yaml + 步骤目录 + 1 镜头 1 分镜） ---------------- */

const FIXTURE_CONFIG_LINES = [
  "formatVersion: 1",
  'minAppVersion: "0.1.0"',
  "pack: official-ai-video",
  "ide: codex",
  "platforms:",
  "  image:",
  "    default: openai",
  "  video:",
  "    default: seedance",
  "workflow:",
  "  enhanced_flow:",
  "    enabled: true",
  "content:",
  "  format_version: 1",
];

function seedMinimalProject(projectRoot: string): void {
  writeFileSync(path.join(projectRoot, "project.config.yaml"), FIXTURE_CONFIG_LINES.join("\n"), "utf8");
  for (const dir of ["01_概念策划", "02_世界设定", "03_分镜与镜头", "04_关键帧生成", "05_视频生成", "06_执行计划", "07_发布物料"]) {
    mkdirSync(path.join(projectRoot, dir), { recursive: true });
  }
  mkdirSync(path.join(projectRoot, "05_视频生成", "_衔接帧"), { recursive: true });
  writeFileSync(path.join(projectRoot, "02_世界设定", "00_设定总表.md"), "# 设定总表\n", "utf8");
  writeFileSync(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "# 图片发片提示词总单\n", "utf8");
  writeFileSync(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "# 视频发片提示词总单\n", "utf8");
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md"), "# 镜头总表\n", "utf8");
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "01_分镜总表.md"), "# 分镜总表\n", "utf8");
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场 001 总览\n", "utf8");
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    ["# 镜头 001：端点夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，端点夹具。",
      "- 画面与动作：夹具动作。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "",
      "```text",
      "端点夹具关键帧提示词。",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：端点夹具视频提示词。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

/* ---------------- 白名单矩阵（evaluateAccess 纯函数，与 service.test.ts 拒绝矩阵同模式） ---------------- */

describe("evaluateAccess 方法白名单矩阵", () => {
  const token = "token-e1";
  const config: AccessConfig = { token, allowedOrigins: ["http://127.0.0.1:12345"] };

  it("POST /api/project/open 合法令牌放行，无令牌 401、错令牌 401（鉴权先于方法判定）", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/project/open", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "POST", path: "/api/project/open", origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
    expect(evaluateAccess({ method: "POST", path: "/api/project/open", origin: null, authorization: "Bearer wrong" }, config)).toMatchObject({ allowed: false, status: 401 });
  });

  it("open 只许 POST：GET /api/project/open → 405", () => {
    expect(evaluateAccess({ method: "GET", path: "/api/project/open", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
  });

  it("create 只许 POST：合法令牌放行，无令牌 401、错方法 405、非法 Origin 403", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/project/create", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "POST", path: "/api/project/create", origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
    expect(evaluateAccess({ method: "GET", path: "/api/project/create", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "POST", path: "/api/project/create", origin: "http://evil.example", authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 403 });
  });

  it("只读端点：GET/HEAD 放行、写方法 405；shots 前缀路径同样受控", () => {
    for (const path of ["/api/project/overview", "/api/project/media-status", "/api/project/shots/shot-001"]) {
      expect(evaluateAccess({ method: "GET", path, origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
      expect(evaluateAccess({ method: "HEAD", path, origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
      expect(evaluateAccess({ method: "POST", path, origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
      expect(evaluateAccess({ method: "DELETE", path, origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    }
  });

  it("红线保持：POST /api/health → 405；DELETE /api/other → 405；GET /api/other 放行（404 由处理器出）", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/health", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "DELETE", path: "/api/other", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "GET", path: "/api/other", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
  });

  it("非法 Origin 一律 403（新端点不豁免）", () => {
    expect(evaluateAccess({ method: "POST", path: "/api/project/open", origin: "http://evil.example", authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 403 });
  });
});

/* ---------------- 端点请求级（真实临时 server + createRequestHandler + fetch） ---------------- */

let tempRoot = "";
let projectRoot = "";
let fingerprintBefore = new Map<string, string>();
let session: ProjectSession | null = null;
let base = "";
let token = "";

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "e1-endpoints-"));
  projectRoot = path.join(tempRoot, "endpoint-fixture");
  mkdirSync(projectRoot);
  seedMinimalProject(projectRoot);
  fingerprintBefore = fingerprintTree(projectRoot);

  session = createProjectSession();
  const config: AccessConfig = { token: "token-endpoint-test", allowedOrigins: [] };
  token = config.token;
  const { base: urlBase } = await listenHandler((req, res) => createRequestHandler(config, session as ProjectSession)(req as never, res as never));
  base = urlBase;
});

afterAll(async () => {
  for (const service of running.splice(0)) await service.close();
  if (tempRoot.length > 0) rmTree(tempRoot);
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe("POST /api/project/open 请求级", () => {
  it("未鉴权 401 并附 Bearer 质询", async () => {
    const response = await fetch(`${base}/api/project/open`, { method: "POST", body: JSON.stringify({ path: projectRoot }) });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("错方法（GET）405", async () => {
    const response = await fetch(`${base}/api/project/open`, { headers: auth() });
    expect(response.status).toBe(405);
  });

  it("坏 JSON → 400 invalid-json；空 path 与未知字段 → 400 invalid-input", async () => {
    const badJson = await fetch(`${base}/api/project/open`, { method: "POST", headers: auth(), body: "not-json" });
    expect(badJson.status).toBe(400);
    const badJsonBody = (await badJson.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(badJsonBody).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(badJsonBody.error.message).toContain("JSON");

    const emptyPath = await fetch(`${base}/api/project/open`, { method: "POST", headers: auth(), body: JSON.stringify({ path: "" }) });
    expect(emptyPath.status).toBe(400);
    expect(await emptyPath.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });

    const unknownField = await fetch(`${base}/api/project/open`, { method: "POST", headers: auth(), body: JSON.stringify({ path: projectRoot, extra: 1 }) });
    expect(unknownField.status).toBe(400);
    expect(await unknownField.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("成功：200 返回格式、内容树与总表入口；路径不存在返回结构化 project-not-found（200 + ok:false）", async () => {
    const ok = await fetch(`${base}/api/project/open`, { method: "POST", headers: auth(), body: JSON.stringify({ path: projectRoot }) });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { ok: boolean; data?: Record<string, unknown> };
    expect(okBody.ok).toBe(true);
    expect(okBody.data?.mode).toBe("content-tree");
    expect(okBody.data?.formatVersion).toBe(1);
    expect(okBody.data?.shotCount).toBe(1);
    // 总表入口带存在性标志（夹具两张总表真实存在）。
    expect(okBody.data?.overviewTables).toMatchObject({
      shotOverview: { relPath: "03_分镜与镜头/00_镜头总表.md", exists: true },
      storyboardOverview: { relPath: "03_分镜与镜头/01_分镜总表.md", exists: true },
    });
    // 树上镜头行带待处理数（ scenes → groups → shots ）。
    const scenes = okBody.data?.scenes as Array<{ groups: Array<{ shots: Array<{ shotId: string; pendingCount: number }> }> }>;
    expect(JSON.stringify(scenes)).toContain("shot-001");
    expect(scenes[0]?.groups[0]?.shots[0]).toMatchObject({ shotId: "shot-001", pendingCount: expect.any(Number) });

    const missing = await fetch(`${base}/api/project/open`, { method: "POST", headers: auth(), body: JSON.stringify({ path: path.join(tempRoot, "nope") }) });
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ ok: false, error: { code: "project-not-found" } });
  });
});

describe("GET 只读端点请求级", () => {
  it("overview 返回完整项目骨架与问题摘要", async () => {
    const response = await fetch(`${base}/api/project/overview`, { headers: auth() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(body).toMatchObject({ ok: true, data: { projectName: "endpoint-fixture", shotCount: 1 } });
    const data = body.data;
    expect(Array.isArray(data.issues)).toBe(true);
    expect((data.issues as unknown[]).length).toBeGreaterThan(0);
    expect(Array.isArray(data.warnings)).toBe(true);
    expect(data.pendingProposals).toEqual([]);
    expect(data.libtv).toEqual({ available: false });
  });

  it("shots/<id> 返回镜头详情；未命中结构化 not_found", async () => {
    const response = await fetch(`${base}/api/project/shots/${encodeURIComponent("shot-001")}`, { headers: auth() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(body).toMatchObject({ ok: true, data: { shotId: "shot-001" } });

    const miss = await fetch(`${base}/api/project/shots/shot-999`, { headers: auth() });
    expect(miss.status).toBe(200);
    expect(await miss.json()).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("media-status 返回媒体计数与按镜头分组；空 shotId → 400", async () => {
    const response = await fetch(`${base}/api/project/media-status`, { headers: auth() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; data: Record<string, unknown> };
    expect(body).toMatchObject({ ok: true, data: { totalAssets: 0 } });
    // 按镜头分组（界面线扩展）：夹具项目无素材记录 → 空数组仍随响应下发。
    expect((body as { data: Record<string, unknown> }).data.byShot).toEqual([]);

    const emptyId = await fetch(`${base}/api/project/media-status?shotId=`, { headers: auth() });
    expect(emptyId.status).toBe(400);
    expect(await emptyId.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("未打开会话时只读端点返回结构化 not-open（第二实例）", async () => {
    const freshSession = createProjectSession();
    const freshConfig: AccessConfig = { token: "token-fresh", allowedOrigins: [] };
    const { base: freshBase, close } = await listenHandler((req, res) => createRequestHandler(freshConfig, freshSession)(req as never, res as never));
    const response = await fetch(`${freshBase}/api/project/overview`, { headers: { authorization: "Bearer token-fresh" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    await close();
  });

  it("health 探针与未知路径 404 兜底保持 M3 行为", async () => {
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "cranefilm-desktop" });

    const unknown = await fetch(`${base}/api/session`, { headers: auth() });
    expect(unknown.status).toBe(404);
  });

  it("零写入：除活动会话锁文件 .cranefilm/project.lock 外，全部只读请求完成后项目目录指纹不变（硬断言）", () => {
    const after = fingerprintTree(projectRoot);
    expect([...after.keys()].filter((k) => !fingerprintBefore.has(k))).toEqual([".cranefilm/project.lock"]);
    for (const [k, v] of fingerprintBefore) expect(after.get(k)).toBe(v);
  });
});

/* ---------------- POST /api/project/refresh（E4 二轮；置于零写入断言之后，本段允许写夹具） ---------------- */

describe("POST /api/project/refresh（树刷新）", () => {
  it("种新镜头后 refresh 返回新摘要（shotCount 变化）；GET → 405；带入参 → 400", async () => {
    const before = await fetch(`${base}/api/project/overview`, { headers: auth() });
    expect(((await before.json()) as { data?: { shotCount: number } }).data?.shotCount).toBe(1);

    // 写夹具：种第二个镜头（镜头汇总 + 1 分镜，结构与首镜头一致）。
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002");
    mkdirSync(shotDir, { recursive: true });
    writeFileSync(
      path.join(shotDir, "00_镜头-002.md"),
      ["# 镜头 002：刷新夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：12秒", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段画面与动作",
        "",
        "- 画面与动作：镜头 002 的夹具动作描述。",
        "",
        "## 三、视频提示词",
        "",
        "```text",
        "镜头2：夹具提示词。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );

    const refreshed = await fetch(`${base}/api/project/refresh`, { method: "POST", headers: auth() });
    expect(refreshed.status).toBe(200);
    const body = (await refreshed.json()) as { ok: boolean; data?: { shotCount: number; projectName: string; mode: string } };
    expect(body.ok).toBe(true);
    expect(body.data?.shotCount).toBe(2);
    expect(body.data?.projectName).toBe("endpoint-fixture");
    expect(body.data?.mode).toBe("content-tree");

    const wrongMethod = await fetch(`${base}/api/project/refresh`, { headers: auth() });
    expect(wrongMethod.status).toBe(405);

    const withBody = await fetch(`${base}/api/project/refresh`, { method: "POST", headers: auth(), body: JSON.stringify({ extra: 1 }) });
    expect(withBody.status).toBe(400);
    expect(await withBody.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("未打开项目的会话：refresh 回结构化 not-open", async () => {
    const freshSession = createProjectSession();
    const freshConfig: AccessConfig = { token: "token-refresh-fresh", allowedOrigins: [] };
    const { base: freshBase, close } = await listenHandler((req, res) => createRequestHandler(freshConfig, freshSession)(req as never, res as never));
    const response = await fetch(`${freshBase}/api/project/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${freshConfig.token}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "not-open" } });
    await close();
  });
});

/* ---------------- POST /api/project/create（从空文件夹新建 → 自动进入项目） ---------------- */
// 独立会话 + 独立临时目录：不污染上面 GET 只读端点的「零写入指纹」硬断言，
// 也不改变主会话的当前项目状态。目录挂在 tempRoot 下，由顶层 afterAll 一并清理。

describe("POST /api/project/create 请求级（新建闭环）", () => {
  let createBase = "";
  let createToken = "";
  let createCaseRoot = "";
  let createSession: ProjectSession | null = null;

  beforeAll(async () => {
    createCaseRoot = path.join(tempRoot, "create-cases");
    mkdirSync(createCaseRoot, { recursive: true });
    const createConfig: AccessConfig = { token: "token-create-test", allowedOrigins: [] };
    createToken = createConfig.token;
    // 会话必须在所有请求之间复用：create 成功后「自动进入」的状态就存在这个实例里。
    createSession = createProjectSession();
    const { base: urlBase } = await listenHandler((req, res) =>
      createRequestHandler(createConfig, createSession as ProjectSession)(req as never, res as never));
    createBase = urlBase;
  });

  function createAuth(): Record<string, string> {
    return { authorization: `Bearer ${createToken}` };
  }

  function postCreate(body: unknown, headers: Record<string, string> = createAuth()): Promise<Response> {
    return fetch(`${createBase}/api/project/create`, { method: "POST", headers, body: JSON.stringify(body) });
  }

  it("协议层：未鉴权 401、GET 405、坏 JSON/空 path/未知字段 400", async () => {
    const noAuth = await postCreate({ path: "E:/whatever" }, {});
    expect(noAuth.status).toBe(401);

    const wrongMethod = await fetch(`${createBase}/api/project/create`, { headers: createAuth() });
    expect(wrongMethod.status).toBe(405);

    const badJson = await fetch(`${createBase}/api/project/create`, { method: "POST", headers: createAuth(), body: "not-json" });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });

    const emptyPath = await postCreate({ path: "" });
    expect(emptyPath.status).toBe(400);
    expect(await emptyPath.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });

    const unknownField = await postCreate({ path: "E:/whatever", extra: 1 });
    expect(unknownField.status).toBe(400);
    expect(await unknownField.json()).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });

  it("成功：空文件夹成为项目根，返回与 open 同形摘要；随后会话已自动进入该项目", async () => {
    const target = path.join(createCaseRoot, "新建的项目");
    mkdirSync(target);

    const created = await postCreate({ path: target });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { ok: boolean; data?: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(body.data?.projectRoot).toBe(path.resolve(target));
    expect(body.data?.projectName).toBe("新建的项目");
    expect(body.data?.mode).toBe("content-tree");
    expect(body.data?.shotCount).toBe(0);
    expect(existsSync(path.join(target, "project.config.yaml"))).toBe(true);

    // 自动进入：概览端点应直接出数（会话已打开该项目，不用再次 open）。
    const overview = await fetch(`${createBase}/api/project/overview`, { headers: createAuth() });
    expect(overview.status).toBe(200);
    expect(await overview.json()).toMatchObject({ ok: true, data: { projectName: "新建的项目" } });
  });

  it("已有项目不被覆盖：对刚创建的项目再调 create 返回结构化拒绝，配置字节不变", async () => {
    const target = path.join(createCaseRoot, "新建的项目");
    const configPath = path.join(target, "project.config.yaml");
    const original = readFileSync(configPath, "utf8");

    const response = await postCreate({ path: target });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "create-existing-project" } });
    expect(readFileSync(configPath, "utf8")).toBe(original);
  });

  it("非空目录被拒绝且零覆盖：目录指纹不变", async () => {
    const target = path.join(createCaseRoot, "非空目录");
    mkdirSync(target);
    writeFileSync(path.join(target, "用户文件.txt"), "不能覆盖我\n", "utf8");
    const before = fingerprintTree(target);

    const response = await postCreate({ path: target });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "create-directory-not-empty" } });
    expect(fingerprintTree(target)).toEqual(before);
    expect(readFileSync(path.join(target, "用户文件.txt"), "utf8")).toBe("不能覆盖我\n");
  });

  it("不存在的路径明确拒绝；旧「打开已有项目」流程不回归", async () => {
    const missing = await postCreate({ path: path.join(createCaseRoot, "不存在的目录") });
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ ok: false, error: { code: "create-path-not-found" } });

    await session?.close();

    // 新建失败/成功之后，既有 open 端点仍按原合同工作（路径来自原有 fixture）。
    const opened = await fetch(`${createBase}/api/project/open`, {
      method: "POST",
      headers: createAuth(),
      body: JSON.stringify({ path: projectRoot }),
    });
    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({ ok: true, data: { mode: "content-tree", projectName: "endpoint-fixture" } });
  });
});
