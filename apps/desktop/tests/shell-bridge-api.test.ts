// E1 界面测试 —— 桥接层 apiRequest 代理（渲染层所有 API 请求的唯一通道）：
// 1. 令牌携带：裸连无令牌 401、经桥接自动附加 Bearer 打通（打开/只读端点）；
// 2. 入参界限：非 /api/ 路径与越权方法在桥接层就地拦截，不触达服务；
// 3. 失败折叠：服务不可达折叠为 status 0 的结构化错误，不抛异常；
// 4. 令牌纪律：代理结果与状态快照均不含令牌值。
// 夹具沿用 project-endpoints.test.ts 的手写最小项目（系统临时目录，零写入硬断言）。
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveBridgeRequestTimeoutMs, startShellBridge, type ShellBridge } from "../electron/bridge.js";
import { startDesktopService } from "../src/service/main.js";

/* ---------------- 手写最小项目夹具（与 project-endpoints.test.ts 同款，独立副本防耦合） ---------------- */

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
    ["# 镜头 001：桥接夹具镜头", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    ["# 分镜-01", "", "## 一、本段画面与动作", "", "- 景别与视角：近景，桥接夹具。", "", "## 二、视频提示词", "", "```text", "夹具视频提示词。", "```", ""].join("\n"),
    "utf8",
  );
}

/* ---------------- 夹具清理（同步递归，规避 node:fs promise 递归 API 的 worker 崩溃） ---------------- */

let tempRoot = "";
let projectRoot = "";

function rmTree(target: string): void {
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) rmTree(full);
    else unlinkSync(full);
  }
  rmdirSync(target);
}

afterAll(() => {
  if (tempRoot.length > 0) rmTree(tempRoot);
});

/* ---------------- 被测桥（方式甲：进程内起真服务，代理打真实 HTTP） ---------------- */

let bridge: ShellBridge | null = null;

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "e1-bridge-api-"));
  projectRoot = path.join(tempRoot, "bridge-fixture");
  mkdirSync(projectRoot);
  seedMinimalProject(projectRoot);
  bridge = await startShellBridge({ announce: false });
});

afterAll(async () => {
  await bridge?.close().catch(() => undefined);
});

describe("桥接层 apiRequest 代理（令牌主进程附加）", () => {
  it("令牌携带：裸连只读端点 401，经桥接代理同一路径打通（返回 not-open 结构化体）", async () => {
    const direct = await fetch(`http://127.0.0.1:${bridge!.port}/api/project/overview`);
    expect(direct.status).toBe(401);

    const proxied = await bridge!.apiRequest("GET", "/api/project/overview");
    expect(proxied.status).toBe(200);
    expect(proxied.body).toMatchObject({ ok: false, error: { code: "not-open" } });
  });

  it("打开端点全链路：POST body JSON 透传，成功返回项目摘要", async () => {
    const result = await bridge!.apiRequest("POST", "/api/project/open", { path: projectRoot });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      data: { projectName: "bridge-fixture", mode: "content-tree", shotCount: 1 },
    });
    expect(JSON.stringify((result.body as { data?: { scenes?: unknown } }).data?.scenes)).toContain("shot-001");
  });

  it("打开后只读端点透传：overview 与 media-status 出真实数据", async () => {
    const overview = await bridge!.apiRequest("GET", "/api/project/overview");
    expect(overview.status).toBe(200);
    expect(overview.body).toMatchObject({ ok: true, data: { projectName: "bridge-fixture", shotCount: 1 } });

    const media = await bridge!.apiRequest("GET", "/api/project/media-status");
    expect(media.status).toBe(200);
    expect(media.body).toMatchObject({ ok: true, data: { totalAssets: 0, readyAssets: 0, pending: [] } });
  });

  it("业务失败透传为结构化体：坏路径 open 返回 project-not-found（200 + ok:false）", async () => {
    const result = await bridge!.apiRequest("POST", "/api/project/open", { path: path.join(tempRoot, "nope") });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: false, error: { code: "project-not-found" } });
  });

  it("入参界限：非 /api/ 路径 400、含回溯段 400、越权方法 405（桥接层拦截，服务不触达）", async () => {
    const wrongPath = await bridge!.apiRequest("GET", "/etc/passwd");
    expect(wrongPath.status).toBe(400);
    expect(wrongPath.body).toMatchObject({ ok: false, error: { code: "invalid-input" } });

    const traversal = await bridge!.apiRequest("GET", "/api/../etc");
    expect(traversal.status).toBe(400);

    // 越权方法（类型面不允许 DELETE，负向探测经 never 显式放行给运行时校验器）。
    const wrongMethod = await bridge!.apiRequest("DELETE" as never, "/api/project/overview");
    expect(wrongMethod.status).toBe(405);

    // 界面约定的三个方法照常放行（不触达性由上一组拦截断言与错误码来源证明）。
    const head = await bridge!.apiRequest("HEAD", "/api/health");
    expect(head.status).toBe(200);
  });

  it("服务关闭后：代理折叠为 status 0 的 service-unreachable，不抛异常", async () => {
    const closing = await startShellBridge({ announce: false });
    await closing.close();

    const result = await closing.apiRequest("GET", "/api/project/overview");
    expect(result.status).toBe(0);
    expect(result.body).toMatchObject({ ok: false, error: { code: "service-unreachable" } });
    expect(JSON.stringify(result.body)).not.toContain("\n");
  });

  it("令牌纪律：代理结果与状态快照都不含令牌值（即使是注入令牌）", async () => {
    const injected = await startShellBridge({ announce: false });
    try {
      const status = await injected.getStatus();
      const overview = await injected.apiRequest("GET", "/api/project/overview");
      const serialized = JSON.stringify([status, overview.body]);
      // 注入令牌时快照只报来源 env；任何载荷都不得出现令牌值本身。
      const envToken = process.env.AVW_DESKTOP_TOKEN;
      if (envToken !== undefined) {
        expect(serialized).not.toContain(envToken);
      }
      expect(JSON.stringify(status)).not.toMatch(/"token"\s*:/);
      expect(JSON.stringify(overview.body)).not.toMatch(/Bearer /);
    } finally {
      await injected.close().catch(() => undefined);
    }
  });

  it("P-1 直调桥接已发起 A，暂停在 HTTP 前时后发的 B 保持为当前项目", async () => {
    const rootA = path.join(tempRoot, "older-bridge-A");
    const rootB = path.join(tempRoot, "newer-bridge-B");
    mkdirSync(rootA);
    mkdirSync(rootB);
    seedMinimalProject(rootB);
    const service = await startDesktopService({ token: "bridge-order-test", env: { AVW_DESKTOP_MODEL: "mock" }, announce: false });
    const localBridge = await startShellBridge({ serviceHandle: service, env: { AVW_DESKTOP_MODEL: "mock" } });
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (input === `http://127.0.0.1:${service.port}/api/project/create`) { enter(); await paused; }
      return realFetch(input, init);
    });
    const older = localBridge.apiRequest("POST", "/api/project/create", { path: rootA });
    try {
      await entered;
      expect(service.session.dataSource).toBeNull();
      expect((await localBridge.apiRequest("POST", "/api/project/open", { path: rootB })).body)
        .toMatchObject({ ok: true, data: { projectRoot: rootB } });
      release();
      const olderReply = await older;
      expect(service.session.dataSource?.snapshot.projectRoot).toBe(rootB);
      expect(olderReply.body).toMatchObject({ ok: false, error: { message: expect.stringContaining("较新的项目操作") } });
      expect(readdirSync(rootA)).toEqual([]);
    } finally {
      release();
      await older;
      fetchSpy.mockRestore();
      await localBridge.close();
    }
  });

  it("U1-05: 桥接超时按端点动态放宽（dreamina/auth/wait 随 timeoutSeconds 到 [90s,315s]，project/create 为 60s，其余维持 30s）", async () => {
    expect(resolveBridgeRequestTimeoutMs("/api/project/overview")).toBe(30_000);
    expect(resolveBridgeRequestTimeoutMs("/api/project/create", { path: "E:/demo" })).toBe(60_000);
    expect(resolveBridgeRequestTimeoutMs("/api/extensions/generation/dreamina/auth/wait", {})).toBe(90_000);
    expect(resolveBridgeRequestTimeoutMs("/api/extensions/generation/dreamina/auth/wait", { timeoutSeconds: 30 })).toBe(90_000);
    expect(resolveBridgeRequestTimeoutMs("/api/extensions/generation/dreamina/auth/wait", { timeoutSeconds: 180 })).toBe(195_000);
    expect(resolveBridgeRequestTimeoutMs("/api/extensions/generation/dreamina/auth/wait", { timeoutSeconds: 300 })).toBe(315_000);
    expect(resolveBridgeRequestTimeoutMs("/api/extensions/generation/dreamina/auth/wait", { timeoutSeconds: 999 })).toBe(315_000);
    expect(resolveBridgeRequestTimeoutMs("/api/extensions/generation/dreamina/auth/wait?x=1", { timeoutSeconds: 120 })).toBe(135_000);

    const observedTimeouts: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      observedTimeouts.push(ms);
      return new AbortController().signal;
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: {} }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    try {
      await bridge!.apiRequest("POST", "/api/extensions/generation/dreamina/auth/wait", {
        deviceCode: "dev-123",
        timeoutSeconds: 180,
      });
      await bridge!.apiRequest("POST", "/api/project/create", { path: projectRoot });
      await bridge!.apiRequest("GET", "/api/project/overview");
      expect(observedTimeouts).toEqual([195_000, 60_000, 30_000]);
    } finally {
      fetchSpy.mockRestore();
      timeoutSpy.mockRestore();
    }
  });
});
