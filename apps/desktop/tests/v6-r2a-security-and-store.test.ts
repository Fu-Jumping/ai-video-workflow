import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createProject } from "cranefilm/lib/init";
import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { redactSecrets } from "../src/service/log/secret-redactor.js";
import { openProject, ProjectOpenError } from "../src/service/project/open-project.js";
import {
  buildSequenceTableView,
  sequenceFilePath,
  sequencePutInputSchema,
  writeSequenceTable,
} from "../src/service/project/sequence-store.js";
import { createProjectSession } from "../src/service/project/session.js";
import type { SecretCodec } from "../src/service/settings/secret-codec.js";
import { createSettingsRuntime, SETTINGS_FILE_NAME } from "../src/service/settings/store.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const item of servers.splice(0).reverse()) {
    await item.close();
  }
  for (const fx of fixtures.splice(0).reverse()) {
    fx.cleanup();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(options: { writeMode?: "readonly" | "approval" | "direct"; settingsDir?: string } = {}) {
  const token = "v6-r2a-token";
  const env: NodeJS.ProcessEnv = options.writeMode ? { AVW_DESKTOP_WRITE_MODE: options.writeMode } : {};
  const settings = options.settingsDir ? createSettingsRuntime({ directory: options.settingsDir, env }) : undefined;
  const session = createProjectSession({ env, ...(settings ? { settings } : {}) });
  const access: AccessConfig = { token, allowedOrigins: [] };
  const server: Server = createServer(createRequestHandler(access, session) as never);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  servers.push({
    close: async () => {
      await session.close().catch(() => undefined);
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  });
  const base = `http://127.0.0.1:${port}`;
  async function api(method: "GET" | "POST" | "PUT", route: string, body?: unknown) {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as { ok: boolean; data?: any; error?: { code: string; message: string } } };
  }
  return { session, api };
}

function createAsyncDelayCodec(delayDecryptMs = 0): SecretCodec {
  const key = randomBytes(32);
  return {
    kind: "aes-256-gcm",
    label: "test-async-delay",
    isAvailable: () => true,
    unavailableReason: () => null,
    encrypt: (plain: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decrypt: (blob: Buffer) => {
      const iv = blob.subarray(0, 12);
      const tag = blob.subarray(12, 28);
      const data = blob.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    },
    decryptAsync: async (blob: Buffer) => {
      if (delayDecryptMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayDecryptMs));
      }
      const iv = blob.subarray(0, 12);
      const tag = blob.subarray(12, 28);
      const data = blob.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    },
  };
}

describe("F-P1-42 · document-content 与 settings/propose 符号链接任意文件读取防护", () => {
  it("拒绝读取和提案修改指向项目外或 .cranefilm 内的符号链接", async () => {
    const fx = await createHealthCheckFixture("v6-r2a-symlink");
    fixtures.push(fx);
    const outsideDir = await makeTempDir("avw-r2a-secret-");
    const outsideSecret = path.join(outsideDir, "private-key.pem");
    await writeFile(outsideSecret, "SECRET-PRIVATE-TOKEN\n唯一锚点文本\n", "utf8");

    const scriptPath = path.join(fx.projectRoot, "01_概念策划", "剧本.md");
    await unlink(scriptPath);
    await symlink(outsideSecret, scriptPath, "file");

    const avwSecret = path.join(fx.projectRoot, ".cranefilm", "secret-doc.md");
    await mkdir(path.dirname(avwSecret), { recursive: true });
    await writeFile(avwSecret, "INTERNAL-AVW-SECRET\n", "utf8");
    const kernelPath = path.join(fx.projectRoot, "01_概念策划", "故事内核.md");
    await unlink(kernelPath);
    await symlink(avwSecret, kernelPath, "file");

    const { api } = await startServer({ writeMode: "direct" });
    const opened = await api("POST", "/api/project/open", { path: fx.projectRoot });
    expect(opened.json.ok).toBe(true);

    const readOutside = await api("GET", `/api/project/document-content?relPath=${encodeURIComponent("01_概念策划/剧本.md")}`);
    expect(readOutside.json.ok).toBe(false);
    expect(readOutside.json.error?.code).toBe("document-read-failed");
    expect(JSON.stringify(readOutside.json)).not.toContain("SECRET-PRIVATE-TOKEN");

    const readInternalAvw = await api("GET", `/api/project/document-content?relPath=${encodeURIComponent("01_概念策划/故事内核.md")}`);
    expect(readInternalAvw.json.ok).toBe(false);
    expect(readInternalAvw.json.error?.code).toBe("document-read-failed");
    expect(JSON.stringify(readInternalAvw.json)).not.toContain("INTERNAL-AVW-SECRET");

    const proposeOutside = await api("POST", "/api/project/settings/propose", {
      userMessage: "读取越界文件",
      targets: [
        {
          relPath: "01_概念策划/剧本.md",
          oldText: "唯一锚点文本",
          newText: "篡改",
          reason: "test",
        },
      ],
    });
    expect(proposeOutside.json.ok).toBe(false);
    expect(proposeOutside.json.error?.code).toBe("setting-propose-failed");

    // 合法正式文档仍正常读取
    const validDoc = await api("GET", `/api/project/document-content?relPath=${encodeURIComponent("02_世界设定/00_设定总表.md")}`);
    expect(validDoc.json.ok).toBe(true);
    expect(validDoc.json.data.content).toContain("设定总表");
  });
});

describe("F-P1-46 · 已退役 external-refs 端点不再暴露且不落盘", () => {
  it("GET/POST external-refs / relink / remove 均返回 404/405 且不创建 external-refs.json", async () => {
    const fx = await createHealthCheckFixture("v6-r2a-readonly");
    fixtures.push(fx);

    const { api } = await startServer({ writeMode: "readonly" });
    expect((await api("POST", "/api/project/open", { path: fx.projectRoot })).json.ok).toBe(true);

    const addRes = await api("POST", "/api/project/external-refs", { path: "note.md", grant: "persistent", source: "settings" });
    expect([404, 405]).toContain(addRes.status);

    const relinkRes = await api("POST", "/api/project/external-refs/relink", { id: "ext-1", newPath: "note.md" });
    expect([404, 405]).toContain(relinkRes.status);

    const removeRes = await api("POST", "/api/project/external-refs/remove", { id: "ext-1" });
    expect([404, 405]).toContain(removeRes.status);

    const listRes = await api("GET", "/api/project/external-refs");
    expect([404, 405]).toContain(listRes.status);

    expect(existsSync(path.join(fx.projectRoot, ".cranefilm", "external-refs.json"))).toBe(false);
  });
});

describe("F-P1-50 · openProject 版本兼容与 V5 遗留项目识别", () => {
  it("默认 0.1.0 正常打开 minAppVersion 0.1.0 项目，拒绝 0.2.0 与 0.4.0 项目", async () => {
    const base = await makeTempDir("avw-r2a-open-ver-");
    const root01 = await createProject({
      targetRoot: base,
      projectName: "proj-01",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const opened01 = await openProject(root01);
    expect(opened01.projectName).toBe("proj-01");

    const root02 = await createProject({
      targetRoot: base,
      projectName: "proj-02",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const cfg02 = path.join(root02, "project.config.yaml");
    await writeFile(cfg02, (await readFile(cfg02, "utf8")).replace(/minAppVersion:\s*["']?0\.1\.0["']?/u, 'minAppVersion: "0.2.0"'), "utf8");
    const err02 = await openProject(root02).catch((err: unknown) => err);
    expect(err02).toBeInstanceOf(ProjectOpenError);
    expect((err02 as ProjectOpenError).code).toBe("newer-version-project");

    const root04 = await createProject({
      targetRoot: base,
      projectName: "proj-04",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const cfg04Path = path.join(root04, "project.config.yaml");
    await writeFile(cfg04Path, (await readFile(cfg04Path, "utf8")).replace(/minAppVersion:\s*["']?0\.1\.0["']?/u, 'minAppVersion: "0.4.0"'), "utf8");
    const err04 = await openProject(root04).catch((err: unknown) => err);
    expect(err04).toBeInstanceOf(ProjectOpenError);
    expect((err04 as ProjectOpenError).code).toBe("newer-version-project");
  });

  it("显式识别含 桌面智能体/ 且缺 formatVersion 的 V5 遗留项目并零写入只读拒绝", async () => {
    const base = await makeTempDir("avw-r2a-v5-");
    const legacyRoot = await createProject({
      targetRoot: base,
      projectName: "legacy-v5",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
    });
    const cfgPath = path.join(legacyRoot, "project.config.yaml");
    const rawCfg = await readFile(cfgPath, "utf8");
    await writeFile(cfgPath, rawCfg.replace(/^formatVersion:.*\r?\n/mu, ""), "utf8");
    await mkdir(path.join(legacyRoot, "桌面智能体"), { recursive: true });
    await writeFile(path.join(legacyRoot, "桌面智能体", "sequence.json"), "{}", "utf8");
    await rm(path.join(legacyRoot, ".cranefilm"), { recursive: true, force: true });

    const err = await openProject(legacyRoot).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectOpenError);
    expect((err as ProjectOpenError).code).toBe("legacy-or-incomplete-project");
    expect((err as ProjectOpenError).message).toContain("桌面智能体");
    expect((err as ProjectOpenError).hint).toContain("迁移");
    expect(existsSync(path.join(legacyRoot, ".cranefilm"))).toBe(false);
  });
});

describe("F-P1-51 · 持久化损坏备份（.corrupt-*.bak）与防静默覆盖", () => {
  it("sequence.json 损坏时无指纹写入也被阻断，确认 resetCorrupt 后先原子备份再写入且保留 USAGE_ID_PATTERN", async () => {
    const fx = await createHealthCheckFixture("v6-r2a-seq-corrupt");
    fixtures.push(fx);
    const seqPath = sequenceFilePath(fx.projectRoot);
    await mkdir(path.dirname(seqPath), { recursive: true });
    await writeFile(seqPath, "{ broken-sequence-json", "utf8");

    // 纯读返回 invalid，不修改磁盘
    const view = await buildSequenceTableView(fx.projectRoot);
    expect(view.ok).toBe(false);
    if (!view.ok) expect(view.error.code).toBe("sequence-file-invalid");

    // 无指纹默认写入必须被拦截
    const input = sequencePutInputSchema.parse({
      usages: [{ usageId: "u_ok-1", shotId: "shot-001", storyboardIds: ["storyboard-01"] }],
    });
    const blocked = await writeSequenceTable(fx.projectRoot, input);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("sequence-file-invalid");
    expect(await readFile(seqPath, "utf8")).toBe("{ broken-sequence-json");

    // 保留 F-P0-08 USAGE_ID_PATTERN 校验
    expect(sequencePutInputSchema.safeParse({ usages: [{ usageId: "../../evil", shotId: "shot-001", storyboardIds: [] }] }).success).toBe(false);

    // 显式 resetCorrupt 后先备份再写入
    const resetRes = await writeSequenceTable(fx.projectRoot, input, { resetCorrupt: true });
    expect(resetRes.ok).toBe(true);
    const avwEntries = await readdir(path.join(fx.projectRoot, ".cranefilm"));
    const bak = avwEntries.find((name) => name.startsWith("sequence.json.corrupt-") && name.endsWith(".bak"));
    expect(bak).toBeDefined();
    expect(await readFile(path.join(fx.projectRoot, ".cranefilm", bak!), "utf8")).toBe("{ broken-sequence-json");
  });

  it("edl-checklist.json 损坏时读不写盘，首次写入前原子备份", async () => {
    const fx = await createHealthCheckFixture("v6-r2a-corrupt-bak");
    fixtures.push(fx);
    const avwDir = path.join(fx.projectRoot, ".cranefilm");
    await mkdir(avwDir, { recursive: true });
    const edlPath = path.join(avwDir, "edl-checklist.json");
    await writeFile(edlPath, "{ broken-edl", "utf8");

    const { api } = await startServer({ writeMode: "direct" });
    expect((await api("POST", "/api/project/open", { path: fx.projectRoot })).json.ok).toBe(true);
    const edlGet = await api("GET", "/api/delivery/edl-checklist");
    expect(edlGet.json.ok).toBe(true);
    expect((await readdir(avwDir)).some((n) => n.startsWith("edl-checklist.json.corrupt-"))).toBe(false);

    const toggled = await api("POST", "/api/delivery/edl-checklist/toggle", { itemId: "edl-test-1", checked: true });
    expect(toggled.json.ok).toBe(true);
    const afterEdl = await readdir(avwDir);
    const edlBak = afterEdl.find((n) => n.startsWith("edl-checklist.json.corrupt-") && n.endsWith(".bak"));
    expect(edlBak).toBeDefined();
    expect(await readFile(path.join(avwDir, edlBak!), "utf8")).toBe("{ broken-edl");
  });
});

describe("F-P1-52 · 并发写锁与设置读写竞态保护", () => {
  it("GET /api/settings (load) 与 saveLibTvCredentials 并发时绝不回滚凭据或注销脱敏密钥", async () => {
    const dir = await makeTempDir("avw-r2a-settings-race-");
    const codec = createAsyncDelayCodec(40);
    const runtime = createSettingsRuntime({ directory: dir, secretCodec: codec, env: {} });

    // 先保存旧凭据并写盘
    const oldToken = "libtv-old-secret-token-1111";
    const newToken = "libtv-new-secret-token-2222";
    expect((await runtime.saveLibTvCredentials({ usertoken: oldToken })).ok).toBe(true);

    // 触发一次慢解密 load()，同时紧接着并发保存新凭据
    const loadPromise = runtime.load();
    const savePromise = runtime.saveLibTvCredentials({ usertoken: newToken });
    await Promise.all([loadPromise, savePromise]);

    const currentCred = runtime.generationPlatformCredential("libtv");
    expect(currentCred.credentials?.usertoken).toBe(newToken);
    expect(redactSecrets(`leak ${newToken}`)).not.toContain(newToken);

    // 验证即使随后再调 load()，仍保持新凭据且脱敏生效
    const viewAfter = await runtime.load();
    expect(viewAfter.generationExtension.libtvCredentialsConfigured).toBe(true);
    expect(runtime.generationPlatformCredential("libtv").credentials?.usertoken).toBe(newToken);
    expect(redactSecrets(`leak ${newToken}`)).not.toContain(newToken);
  });

  it("PUT /api/project/generation-config 与 PUT /api/project/config 并发不丢更新", async () => {
    const fx = await createHealthCheckFixture("v6-r2a-lock");
    fixtures.push(fx);
    const charADir = path.join(fx.projectRoot, "02_世界设定", "角色", "甲");
    const charBDir = path.join(fx.projectRoot, "02_世界设定", "角色", "乙");
    await mkdir(charADir, { recursive: true });
    await mkdir(charBDir, { recursive: true });
    await writeFile(
      path.join(charADir, "00_甲.md"),
      [
        "# 甲",
        "- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        "- 主角色：是",
        "- 三视图引用：@甲三视图",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(charBDir, "00_乙.md"),
      [
        "# 乙",
        "- ID：chr-bbbbbbbbbbbbbbbbbbbbbbbb",
        "- 主角色：否",
        "- 三视图引用：@乙三视图",
        "",
      ].join("\n"),
      "utf8",
    );

    const { api } = await startServer({ writeMode: "direct" });
    expect((await api("POST", "/api/project/open", { path: fx.projectRoot })).json.ok).toBe(true);

    const [r1, r2, r3] = await Promise.all([
      api("PUT", "/api/project/generation-config", { targetId: "base:chr-aaaaaaaaaaaaaaaaaaaaaaaa", model: "mj-v8.2", settings: {} }),
      api("PUT", "/api/project/generation-config", { targetId: "base:chr-bbbbbbbbbbbbbbbbbbbbbbbb", model: "lib-prism", settings: {} }),
      api("PUT", "/api/project/config", { fps: 30 }),
    ]);
    expect(r1.json.ok).toBe(true);
    expect(r2.json.ok).toBe(true);
    expect(r3.json.ok).toBe(true);

    const genCfg = await api("GET", "/api/project/generation-config");
    expect(genCfg.json.ok).toBe(true);
    expect(genCfg.json.data.targets["base:chr-aaaaaaaaaaaaaaaaaaaaaaaa"]?.model).toBe("mj-v8.2");
    expect(genCfg.json.data.targets["base:chr-bbbbbbbbbbbbbbbbbbbbbbbb"]?.model).toBe("lib-prism");
    const projCfg = await api("GET", "/api/project/config");
    expect(projCfg.json.data.fps).toBe(30);
    expect(existsSync(path.join(fx.projectRoot, SETTINGS_FILE_NAME))).toBe(false);
  });
});
