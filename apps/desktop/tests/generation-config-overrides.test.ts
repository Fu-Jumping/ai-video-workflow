// Step 2 生成配置覆盖专项：项目默认与每目标覆盖写回同一个 project.config.yaml；
// 快速连改、重启恢复、非法参数与不存在的目标都给出结构化结果，写失败不静默吞掉。
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createProject } from "ai-video-workflow/lib/init";

const CHARACTER = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const STATE = "sta-aaaaaaaaaaaaaaaaaaaaaaaa";
const SCENE = "scn-aaaaaaaaaaaaaaaaaaaaaaaa";
const ANGLE = "ang-aaaaaaaaaaaaaaaaaaaaaaaa";
const createdRoots: string[] = [];
const running: Array<{ server: Server; close(): Promise<void> }> = [];

let projectRoot = "";
let token = "token-generation-config";
let base = "";
let configPath = "";

async function openServer(name: string): Promise<{ base: string; token: string }> {
  const session = createProjectSession();
  const config: AccessConfig = { token, allowedOrigins: [] };
  const server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  running.push({ server, close: async () => {
    await session.close().catch(() => undefined);
    await new Promise<void>((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  } });
  const opened = await fetch(`http://127.0.0.1:${port}/api/project/open`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ path: projectRoot }),
  });
  expect(opened.status).toBe(200);
  expect(((await opened.json()) as { ok: boolean }).ok).toBe(true);
  return { base: `http://127.0.0.1:${port}`, token };
}

function headers(): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function put(body: unknown, targetBase = base): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${targetBase}/api/project/generation-config`, { method: "PUT", headers: headers(), body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function get(targetBase = base): Promise<Record<string, unknown>> {
  const response = await fetch(`${targetBase}/api/project/generation-config`, { headers: headers() });
  return ((await response.json()) as { data: Record<string, unknown> }).data;
}

beforeAll(async () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "avw-generation-config-"));
  createdRoots.push(sandbox);
  projectRoot = path.join(sandbox, "覆盖项目");
  await createProject({ targetRoot: sandbox, projectName: "覆盖项目", pack: "official-ai-video", ide: "codex", imagePlatform: "openai", videoPlatform: "seedance" });
  mkdirSync(path.join(projectRoot, "02_世界设定", "角色", "甲"), { recursive: true });
  writeFileSync(path.join(projectRoot, "02_世界设定", "角色", "甲", "00_甲.md"), [
    "# 甲", `- ID：${CHARACTER}`, "- 主角色：是", "- 三视图引用：@甲三视图",
    "", "### 状态：工作时", `- ID：${STATE}`, "- 外观特征：浅灰短衫。", "",
  ].join("\n"), "utf8");
  mkdirSync(path.join(projectRoot, "02_世界设定", "场景", "早市街口"), { recursive: true });
  writeFileSync(path.join(projectRoot, "02_世界设定", "场景", "早市街口", "00_早市街口.md"), [
    "# 早市街口", `- ID：${SCENE}`, "- 场景图引用：@早市街口场景图",
    "", "### 角度：入口", `- ID：${ANGLE}`, "- 前景元素：竹筐。", "",
  ].join("\n"), "utf8");
  configPath = path.join(projectRoot, "project.config.yaml");
  const opened = await openServer("first");
  base = opened.base;
  token = opened.token;
});

afterAll(async () => {
  for (const item of running.splice(0)) await item.close();
  while (createdRoots.length > 0) rmSync(createdRoots.pop() as string, { recursive: true, force: true });
});

describe("Step 2 项目默认与每目标覆盖", () => {
  it("合法目标写入同一个 project.config.yaml，重启后读回", async () => {
    const result = await put({ targetId: `base:${CHARACTER}`, model: "mj-v8.2", settings: { ratio: "16:9", stylize: "100" } });
    expect(result.body.ok).toBe(true);
    const raw = readFileSync(configPath, "utf8");
    expect(raw).toContain("libtv");
    expect(raw).toContain(`base:${CHARACTER}`);
    expect(raw).toContain("mj-v8.2");
    expect(raw).toContain("stylize");

    const data = await get();
    const targets = data.targets as Record<string, { model: string; settings?: Record<string, unknown> }>;
    expect(targets[`base:${CHARACTER}`]).toMatchObject({ model: "mj-v8.2" });

    for (const item of running.splice(0)) await item.close();
    const restarted = await openServer("restart");
    base = restarted.base;
    const restored = await get(restarted.base);
    expect((restored.targets as Record<string, { model: string; settings?: Record<string, unknown> }>)[`base:${CHARACTER}`]).toMatchObject({ model: "mj-v8.2", settings: { ratio: "16:9", stylize: "100" } });
  });

  it("快速连改按最后一次落盘，文件仍可解析", async () => {
    for (const model of ["lib-prism", "doubao-seedream-5-5", "lib-image-2", "lib-prism"]) {
      const result = await put({ targetId: `state:${CHARACTER}:${STATE}`, model, settings: {} });
      expect(result.body.ok).toBe(true);
    }
    const data = await get();
    const targets = data.targets as Record<string, { model: string }>;
    expect(targets[`state:${CHARACTER}:${STATE}`]?.model).toBe("lib-prism");
    expect(readFileSync(configPath, "utf8")).toContain(`state:${CHARACTER}:${STATE}`);
  });

  it("非法参数与不存在的目标被拒绝，磁盘内容不变", async () => {
    const before = readFileSync(configPath, "utf8");
    const badParam = await put({ targetId: `base:${CHARACTER}`, model: "lib-prism", settings: { ratio: "99:1" } });
    expect(badParam.body.ok).toBe(false);
    expect((badParam.body.error as { code: string }).code).toBe("image-model-settings-invalid");
    expect(readFileSync(configPath, "utf8")).toBe(before);

    const missing = await put({ targetId: "chr-ffffffffffffffffffffffff", model: "lib-prism", settings: {} });
    expect(missing.body.ok).toBe(false);
    expect((missing.body.error as { code: string }).code).toBe("setting-target-not-found");
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  it("类别不符、父子错配、未知与格式错误的目标被拒绝，磁盘不变", async () => {
    const before = readFileSync(configPath, "utf8");
    const invalid = [
      `base:${STATE}`, `foundation:${ANGLE}`, `state:${CHARACTER}:${ANGLE}`,
      `state:${SCENE}:${STATE}`, `state:${CHARACTER}:sta-ffffffffffffffffffffffff`,
      `angle:${SCENE}:${STATE}`, `angle:${CHARACTER}:${ANGLE}`,
      `angle:${SCENE}:ang-ffffffffffffffffffffffff`, "沈安", "base:", "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
    ];
    for (const targetId of invalid) {
      const result = await put({ targetId, model: "lib-prism", settings: {} });
      expect(result.body.ok).toBe(false);
      expect((result.body.error as { code: string }).code).toBe("setting-target-not-found");
      expect(readFileSync(configPath, "utf8")).toBe(before);
    }
    const angle = await put({ targetId: `angle:${SCENE}:${ANGLE}`, model: "lib-prism", settings: {} });
    expect(angle.body.ok).toBe(true);
    expect((await get()).targets).toHaveProperty(`angle:${SCENE}:${ANGLE}`);
  });

  it("写盘失败返回结构化错误，不谎称成功", async () => {
    const response = await fetch(`${base}/api/project/generation-config`, { headers: headers() });
    expect(response.status).toBe(200);
    // 把配置文件换成目录，令写入必然失败；GET 先如实报错，PUT 也不能谎报成功。
    try { unlinkSync(configPath); } catch { /* 文件可能已不存在 */ }
    expect(existsSync(configPath)).toBe(false);
    mkdirSync(configPath);
    const failed = await put({ targetId: `base:${CHARACTER}`, model: "lib-prism", settings: {} });
    expect(failed.body.ok).toBe(false);
    expect((failed.body.error as { code: string }).code).toMatch(/project-config-(write|invalid|read)-failed|project-config-invalid/u);
    rmSync(configPath, { recursive: true, force: true });
  });
});
