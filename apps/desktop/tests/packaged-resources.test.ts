// 安装版「从空文件夹新建项目」的资源合同。
// CLI 的 createProject 用 resolveRepoRoot(moduleDir) 找 packs/official-ai-video/pack.yaml，
// syncProject 还要读 repoRoot/WORKFLOW_OVERVIEW.md。打包后 moduleDir 落在
// resources/app.asar.unpacked/out/main/chunks/，只有把这两份资源作为 extraResources 放到
// resources/ 根，逐级向上才会命中；否则 create 只会折叠成 create-failed。
// 常驻用例守住配置合同与布局（不需要真的打包）；末尾一组在存在 --dir 产物时做真实冒烟。
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { resolveRepoRoot } from "ai-video-workflow/lib/paths";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(desktopRoot, "../..");
const builderConfigPath = path.join(desktopRoot, "electron-builder.yml");

/** 自动发现 --dir 产物：默认 release/win-unpacked，也接受 release/<任意输出名>/win-unpacked。 */
function discoverPackagedResources(): string {
  const releaseRoot = path.join(desktopRoot, "release");
  const candidates = [path.join(releaseRoot, "win-unpacked", "resources")];
  if (existsSync(releaseRoot)) {
    for (const entry of readdirSync(releaseRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(path.join(releaseRoot, entry.name, "win-unpacked", "resources"));
    }
  }
  return (
    candidates.find(
      (directory) =>
        existsSync(path.join(directory, "packs", "official-ai-video", "pack.yaml")) &&
        existsSync(path.join(directory, "WORKFLOW_OVERVIEW.md")) &&
        existsSync(path.join(directory, "app.asar.unpacked", "out", "main", "chunks")),
    ) ?? ""
  );
}

const packagedResources = discoverPackagedResources();
const packagedChunks = path.join(packagedResources, "app.asar.unpacked", "out", "main", "chunks");

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

async function listFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(target);
      else found.push(path.relative(root, target).replaceAll("\\", "/"));
    }
  }
  await walk(root);
  return found.sort();
}

describe("安装版新建项目：随包资源合同与布局", () => {
  it("electron-builder 把 packs 与 WORKFLOW_OVERVIEW.md 声明为 resources/ 根下的随包资源", async () => {
    const config = await readFile(builderConfigPath, "utf8");
    // 不引入新的 YAML 依赖：只对该文件的 extraResources 块做字面合同断言。
    expect(config).toMatch(/^extraResources:/mu);
    expect(config).toMatch(/^\s+- from: \.\.\/\.\.\/packs\/official-ai-video\s*$/mu);
    expect(config).toMatch(/^\s+to: packs\/official-ai-video\s*$/mu);
    expect(config).toMatch(/^\s+- from: \.\.\/\.\.\/WORKFLOW_OVERVIEW\.md\s*$/mu);
    expect(config).toMatch(/^\s+to: WORKFLOW_OVERVIEW\.md\s*$/mu);
  });

  it("打包布局复现：从 asar.unpacked 深目录逐级向上命中 resources，且资源不缺件", async () => {
    const sandbox = await temporary("avw-packaged-layout-");
    const resources = path.join(sandbox, "resources");
    const sourcePack = path.join(repoRoot, "packs", "official-ai-video");
    await cp(sourcePack, path.join(resources, "packs", "official-ai-video"), { recursive: true });
    await cp(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), path.join(resources, "WORKFLOW_OVERVIEW.md"));
    const chunks = path.join(resources, "app.asar.unpacked", "out", "main", "chunks");
    await mkdir(chunks, { recursive: true });

    expect(resolveRepoRoot(chunks)).toBe(resources);
    expect(await listFiles(path.join(resources, "packs", "official-ai-video"))).toEqual(await listFiles(sourcePack));
    for (const anchor of [
      "packs/official-ai-video/pack.yaml",
      "packs/official-ai-video/starters/solo-director-project/README.md",
      "packs/official-ai-video/templates/02_世界设定/00_设定总表.md",
      "packs/official-ai-video/templates/03_分镜与镜头/00_镜头总表.md",
      "packs/official-ai-video/templates/04_关键帧生成/00_图片发片提示词总单.md",
      "packs/official-ai-video/templates/05_视频生成/00_视频发片提示词总单.md",
      "packs/official-ai-video/workflow/indexes/capability-index.md",
      "packs/official-ai-video/skills/film-planner/SKILL.md",
      "WORKFLOW_OVERVIEW.md",
    ]) {
      expect(existsSync(path.join(resources, anchor))).toBe(true);
    }
    expect((await stat(path.join(resources, "WORKFLOW_OVERVIEW.md"))).size).toBeGreaterThan(1000);

    // 反向：拿掉 packs 就解析不到，证明上面的命中不是恒真断言。
    await rm(path.join(resources, "packs"), { recursive: true, force: true });
    expect(() => resolveRepoRoot(chunks)).toThrow(/repository root/u);
  });
});

const packagedChunkFile = existsSync(packagedChunks)
  ? readdirSync(packagedChunks).find((file) => /^main-.*\.m?js$/u.test(file))
  : undefined;
const packagedReady = packagedResources !== "" && packagedChunkFile !== undefined;

interface RunningServiceLike {
  port: number;
  getToken: () => string;
  close: () => Promise<void>;
}
type ServiceStarter = (options?: { token?: string; announce?: boolean }) => Promise<RunningServiceLike>;

// 与 electron-smoke 同款纪律：没有 --dir 产物就整组跳过，绝不伪造「打包已验证」。
describe.skipIf(!packagedReady)("安装版产物：真实 service bundle 新建项目", () => {
  it("打包后的 bundle 起服务 → POST /api/project/create 成功，重复调用零覆盖", async () => {
    const bundle = await import(pathToFileURL(path.join(packagedChunks, packagedChunkFile as string)).href);
    const starters = Object.values(bundle).filter(
      (value): value is ServiceStarter =>
        typeof value === "function" && (value as { name?: string }).name === "startDesktopService",
    );
    expect(starters).toHaveLength(1);
    const service = await starters[0]!({ token: "packaged-create-smoke-token", announce: false });
    const target = await temporary("avw-packaged-create-");
    const url = `http://127.0.0.1:${service.port}/api/project/create`;
    const headers = { authorization: `Bearer ${service.getToken()}`, "content-type": "application/json" };
    try {
      const created = await fetch(url, { method: "POST", headers, body: JSON.stringify({ path: target }) });
      expect(created.status).toBe(200);
      const payload = (await created.json()) as { ok: boolean; data?: Record<string, unknown> };
      expect(payload.ok).toBe(true);
      expect(payload.data?.projectRoot).toBe(path.resolve(target));
      expect(existsSync(path.join(target, "project.config.yaml"))).toBe(true);
      expect(existsSync(path.join(target, "02_世界设定", "00_设定总表.md"))).toBe(true);
      expect(existsSync(path.join(target, "03_分镜与镜头", "00_镜头总表.md"))).toBe(true);
      expect(existsSync(path.join(target, "04_关键帧生成", "00_图片发片提示词总单.md"))).toBe(true);
      expect(existsSync(path.join(target, "05_视频生成", "00_视频发片提示词总单.md"))).toBe(true);
      expect(existsSync(path.join(target, ".codex", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).toBe(true);

      const again = await fetch(url, { method: "POST", headers, body: JSON.stringify({ path: target }) });
      const rejected = (await again.json()) as { ok: boolean; error?: { code?: string } };
      expect(rejected.ok).toBe(false);
      expect(rejected.error?.code).toBe("create-existing-project");
    } finally {
      await service.close();
    }
  }, 60_000);
});
