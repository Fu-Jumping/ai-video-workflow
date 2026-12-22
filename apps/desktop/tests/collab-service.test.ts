// 方向 3 切片 1 桌面端协作后端全覆盖测试：
// 1. evaluateAccess 方法白名单矩阵（/api/project/collab/{status,sync-ides,handoff}）；
// 2. GET /api/project/collab/status 零写入探测、5 客户端 MCP 配置合法性（JSON/TOML 含 Windows 路径转义）、
//    normalizeUnpackedAsarPath 与纯只读 PATH/随包启动器探测；
// 3. POST /api/project/collab/sync-ides 多宿主同步、project.config.yaml 基线同步与 readonly 拦截；
// 4. GET /api/project/collab/handoff 全部 12 target（含 ANN-xxx 工单、手工锁定镜头、缺基线提醒、非法参数 400）；
// 5. project-documents.ts 过滤根目录 CLAUDE.md；create-project / project-config 可选 ide 兼容；
// 6. 构建产物 out/main/mcp-entry.mjs 真实子进程 stdio MCP initialize + tools/list 冒烟（零真实 AI 额度）。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";
import { readProjectConfig } from "ai-video-workflow/lib/project-config";
import { createReviewAnnotation, detectUnpushedChanges, initReviewBaseline } from "ai-video-workflow/lib/review-queue";

import { createRequestHandler, evaluateAccess, type AccessConfig } from "../src/service/main.js";
import {
  COLLAB_HANDOFF_TARGETS,
  buildClientMcpConfigs,
  normalizeUnpackedAsarPath,
  probeMcpLaunchers,
  quoteShellToken,
  type CollabHandoffPromptView,
  type CollabStatusView,
} from "../src/service/project/collab-service.js";
import { discoverPlanningMaterials, readPlanningWorkspaceDocuments } from "../src/service/project/project-documents.js";
import { createProjectSession } from "../src/service/project/session.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const builtMainOutDir = path.join(desktopRoot, "out", "main");
const builtMcpEntryPath = path.join(builtMainOutDir, "mcp-entry.mjs");

const require = createRequire(import.meta.url);
let electronBinaryPath: string | null = null;
try {
  const resolved: unknown = require("electron");
  if (typeof resolved === "string" && existsSync(resolved)) {
    electronBinaryPath = resolved;
  }
} catch {
  electronBinaryPath = null;
}

const servers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rmTreeSync(target: string): void {
  if (!existsSync(target)) return;
  rmSync(target, { recursive: true, force: true });
}

function fingerprintTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isSymbolicLink()) {
        out.set(rel, "symlink");
        continue;
      }
      if (entry.isDirectory()) {
        out.set(`${rel}/`, "dir");
        walk(full);
        continue;
      }
      const st = statSync(full);
      const sha = createHash("sha256").update(readFileSync(full)).digest("hex");
      out.set(rel, `${st.size}:${st.mtimeMs}:${sha}`);
    }
  };
  walk(root);
  return out;
}

function seedCollabFixtureProject(projectRoot: string, ide = "codex"): void {
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(
    path.join(projectRoot, "project.config.yaml"),
    [
      "formatVersion: 1",
      'minAppVersion: "0.1.0"',
      "projectName: 协作后端测试片",
      "pack: official-ai-video",
      `ide: ${ide}`,
      'aspect_ratio: "16:9"',
      "fps: 24",
      "platforms:",
      "  image:",
      "    default: openai",
      "  video:",
      "    default: seedance",
      "    max_shot_seconds: 15",
      "workflow:",
      "  research_step:",
      "    enabled: true",
      "  enhanced_flow:",
      "    enabled: true",
      "  profile: standard",
      "  keyframe_mode: all",
      "content:",
      "  format_version: 1",
      "libtv:",
      "  image_model: lib-image-2.6-s",
      "  video_model: star-video2.5",
    ].join("\n") + "\n",
    "utf8",
  );
  for (const dir of [
    "00_前期研究",
    "01_概念策划",
    "02_世界设定",
    "03_分镜与镜头",
    "04_关键帧生成",
    "05_视频生成",
    "06_执行计划",
    "07_发布物料",
  ]) {
    mkdirSync(path.join(projectRoot, dir), { recursive: true });
  }
  writeFileSync(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\n- 一句话梗概：雨夜孤城送信。\n", "utf8");
  writeFileSync(path.join(projectRoot, "01_概念策划", "剧本.md"), "# 剧本\n\n## 第一场\n\n雨夜长街。\n", "utf8");
  writeFileSync(path.join(projectRoot, "02_世界设定", "00_设定总表.md"), "# 设定总表\n", "utf8");
  writeFileSync(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "# 图片发片提示词总单\n", "utf8");
  writeFileSync(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "# 视频发片提示词总单\n", "utf8");
  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "00_镜头总表.md"), "# 镜头总表\n", "utf8");
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "01_分镜总表.md"), "# 分镜总表\n", "utf8");
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场 001 总览\n", "utf8");
  writeFileSync(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 总览\n", "utf8");
  writeFileSync(
    path.join(shotDir, "00_镜头-001.md"),
    ["# 镜头 001：雨夜推门", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：10秒", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：近景，推门瞬间。",
      "- 画面与动作：雨水顺着门檐滴落。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "",
      "```text",
      "近景电影静帧，雨夜推开木门。",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：近景推进，雨水滑落木门。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

/** 轻量严格 TOML 子集解析器（校验 [table] 头、key = "..."、args = [...] 及反斜杠/引号反转义）。 */
function parseSimpleToml(tomlText: string): Record<string, Record<string, unknown>> {
  const tables: Record<string, Record<string, unknown>> = {};
  let currentTable: Record<string, unknown> | null = null;
  for (const rawLine of tomlText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const headerMatch = line.match(/^\[([A-Za-z0-9_.-]+)\]$/u);
    if (headerMatch) {
      const name = headerMatch[1]!;
      currentTable = {};
      tables[name] = currentTable;
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/u);
    if (!kvMatch || currentTable === null) {
      throw new Error(`Invalid TOML line: ${line}`);
    }
    const [, key, rawVal] = kvMatch;
    // TOML basic string 与字符串数组与 JSON 字面量一致，直接用 JSON.parse 严格校验转义合法性
    currentTable[key!] = JSON.parse(rawVal!);
  }
  return tables;
}

async function startServiceApi(options: { writeMode?: "readonly" | "approval" | "direct" } = {}) {
  const settingsDir = makeTempDir("avw-collab-settings-");
  const settings = createSettingsRuntime({ directory: settingsDir });
  if (options.writeMode) {
    await settings.save({ writeMode: options.writeMode });
  }
  const session = createProjectSession({ settings });
  const token = "collab-slice1-token";
  const access: AccessConfig = { token, allowedOrigins: [] };
  const handler = createRequestHandler(access, session);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request<T = unknown>(
    method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE",
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code: string; message: string } } }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  }

  return { session, settings, request };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
});

afterAll(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    try {
      rmTreeSync(dir);
    } catch {
      // 忽略清理竞争
    }
  }
});

describe("方向 3 切片 1：协作端点方法白名单", () => {
  const token = "slice1-auth-token";
  const config: AccessConfig = { token, allowedOrigins: ["http://127.0.0.1:4321"] };

  it("三个协作端点严格执行方法白名单、Bearer 鉴权与 Origin 拦截", () => {
    for (const readPath of ["/api/project/collab/status", "/api/project/collab/handoff"]) {
      expect(evaluateAccess({ method: "GET", path: readPath, origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
      expect(evaluateAccess({ method: "HEAD", path: readPath, origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
      expect(evaluateAccess({ method: "POST", path: readPath, origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
      expect(evaluateAccess({ method: "DELETE", path: readPath, origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
      expect(evaluateAccess({ method: "GET", path: readPath, origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
      expect(evaluateAccess({ method: "GET", path: readPath, origin: "http://evil.example", authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 403 });
    }

    expect(evaluateAccess({ method: "POST", path: "/api/project/collab/sync-ides", origin: null, authorization: `Bearer ${token}` }, config)).toEqual({ allowed: true });
    expect(evaluateAccess({ method: "GET", path: "/api/project/collab/sync-ides", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "PUT", path: "/api/project/collab/sync-ides", origin: null, authorization: `Bearer ${token}` }, config)).toMatchObject({ allowed: false, status: 405 });
    expect(evaluateAccess({ method: "POST", path: "/api/project/collab/sync-ides", origin: null, authorization: null }, config)).toMatchObject({ allowed: false, status: 401 });
  });
});

describe("方向 3 切片 1：MCP 启动器探测与 5 客户端配置片段合法性", () => {
  it("normalizeUnpackedAsarPath 仅按独立段边界规范化 app.asar（忽略大小写），跳过 app.asar.unpacked 与非独立段", () => {
    expect(normalizeUnpackedAsarPath("D:\\App\\resources\\app.asar\\out\\main\\mcp-entry.mjs")).toBe(
      "D:\\App\\resources\\app.asar.unpacked\\out\\main\\mcp-entry.mjs",
    );
    expect(normalizeUnpackedAsarPath("D:\\App\\resources\\APP.ASAR\\out\\main\\mcp-entry.mjs")).toBe(
      "D:\\App\\resources\\app.asar.unpacked\\out\\main\\mcp-entry.mjs",
    );
    expect(normalizeUnpackedAsarPath("/opt/app/resources/app.asar/out/main/mcp-entry.mjs")).toBe(
      "/opt/app/resources/app.asar.unpacked/out/main/mcp-entry.mjs",
    );
    expect(normalizeUnpackedAsarPath("D:\\App\\resources\\app.asar.unpacked\\out\\main\\mcp-entry.mjs")).toBe(
      "D:\\App\\resources\\app.asar.unpacked\\out\\main\\mcp-entry.mjs",
    );
    expect(normalizeUnpackedAsarPath("D:\\App\\my-app.asar\\out\\main\\mcp-entry.mjs")).toBe(
      "D:\\App\\my-app.asar\\out\\main\\mcp-entry.mjs",
    );
    expect(normalizeUnpackedAsarPath("app.asar/out/main/mcp-entry.mjs")).toBe(
      "app.asar.unpacked/out/main/mcp-entry.mjs",
    );
  });

  it("P1-2: quoteShellToken 按平台安全引用（防 $work/反引号/$(...)/单双引号/反斜杠/控制换行与空字节）", () => {
    const trickyWinDir = 'D:\\$work\\film "alpha"\\director\'s `cut` $(whoami)\\';
    const quotedWin = quoteShellToken(trickyWinDir, { platform: "win32" });
    expect(quotedWin).toBe("'D:\\$work\\film \"alpha\"\\director''s `cut` $(whoami)\\'");
    expect(quotedWin).not.toMatch(/[\r\n\0]/u);

    const trickyPosixDir = "/tmp/$work/film \"alpha\"/director's `cut` $(whoami)/a\\b";
    const quotedPosix = quoteShellToken(trickyPosixDir, { platform: "linux" });
    expect(quotedPosix).toBe("'/tmp/$work/film \"alpha\"/director'\\''s `cut` $(whoami)/a\\b'");

    // POSIX 下即使仅含反斜杠也必须单引号包裹，防止反斜杠被转义吃掉
    expect(quoteShellToken("foo\\bar", { platform: "darwin" })).toBe("'foo\\bar'");
    // Windows 下纯安全盘符路径免多余引号，但尾部反斜杠必须单引号包裹
    expect(quoteShellToken("D:\\demo\\proj", { platform: "win32" })).toBe("D:\\demo\\proj");
    expect(quoteShellToken("D:\\demo\\proj\\", { platform: "win32" })).toBe("'D:\\demo\\proj\\'");

    // 清理 \r/\n/\0 且空串返回 ''
    expect(quoteShellToken("a\rb\nc\0d", { platform: "win32" })).toBe("abcd");
    expect(quoteShellToken("foo\nrm -rf /", { platform: "linux" })).toBe("'foorm -rf /'");
    expect(quoteShellToken("", { platform: "win32" })).toBe("''");
    expect(quoteShellToken("", { platform: "linux" })).toBe("''");
  });

  it("P2-4: Windows PATH 探测跳过无扩展名文件，仅命中可执行扩展名", () => {
    const fakeBin = makeTempDir("avw-probe-win-noext-");
    writeFileSync(path.join(fakeBin, "ai-video-workflow"), "#!/bin/sh\n", "utf8");

    const withoutExt = probeMcpLaunchers({
      platform: "win32",
      resourcesPath: null,
      searchBaseDir: fakeBin,
      repoRoot: null,
      env: { PATH: fakeBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    });
    expect(withoutExt.globalCli.available).toBe(false);
    expect(withoutExt.globalCli.source).toBe("unavailable");

    const cmdFile = path.join(fakeBin, "ai-video-workflow.cmd");
    writeFileSync(cmdFile, "@echo off\n", "utf8");
    const withCmd = probeMcpLaunchers({
      platform: "win32",
      resourcesPath: null,
      searchBaseDir: fakeBin,
      repoRoot: null,
      env: { PATH: fakeBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    });
    expect(withCmd.globalCli.available).toBe(true);
    expect(withCmd.globalCli.resolvedPath).toBe(cmdFile);
  });

  it("probeMcpLaunchers 纯只读探测 PATH 与随包入口，且 5 客户端 JSON/TOML（含 0x7F 转义）与 Claude/Codex 命令参数顺序安全合法", () => {
    const fakeEnvRoot = makeTempDir("avw-probe-launcher-");
    const fakeBin = path.join(fakeEnvRoot, "bin");
    const fakeResources = path.join(fakeEnvRoot, "resources");
    const fakeEntryDir = path.join(fakeResources, "app.asar.unpacked", "out", "main");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(fakeEntryDir, { recursive: true });
    const fakeCmd = path.join(fakeBin, "ai-video-workflow.cmd");
    const fakeEntry = path.join(fakeEntryDir, "mcp-entry.mjs");
    writeFileSync(fakeCmd, "@echo off\n", "utf8");
    writeFileSync(fakeEntry, "export {};\n", "utf8");

    const launcher = probeMcpLaunchers({
      platform: "win32",
      execPath: "C:\\Program Files\\AVW Desktop\\AVW Desktop.exe",
      resourcesPath: fakeResources,
      searchBaseDir: fakeEnvRoot,
      repoRoot: null,
      env: { PATH: fakeBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    });

    expect(launcher.bundled.available).toBe(true);
    expect(launcher.bundled.entryPath).toBe(fakeEntry);
    expect(launcher.bundled.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    expect(launcher.globalCli.available).toBe(true);
    expect(launcher.globalCli.source).toBe("path");
    expect(launcher.recommendedMode).toBe("bundled");

    const windowsProject = 'D:\\$work\\film "alpha"\\director\'s cut\\镜头项目';
    const configs = buildClientMcpConfigs(windowsProject, "cursor", launcher, { platform: "win32" });
    expect(configs.map((item) => item.client)).toEqual([
      "cursor",
      "claude-code",
      "codex",
      "trae",
      "antigravity",
      "windsurf",
      "cline",
      "gemini-cli",
      "vscode-copilot",
      "opencode",
      "cherry-studio",
    ]);
    expect(configs.filter((item) => item.tier === "primary").map((item) => item.client)).toEqual([
      "cursor",
      "claude-code",
      "codex",
      "trae",
      "antigravity",
    ]);
    expect(configs.filter((item) => item.tier === "more").map((item) => item.client)).toEqual([
      "windsurf",
      "cline",
      "gemini-cli",
      "vscode-copilot",
      "opencode",
      "cherry-studio",
    ]);

    const forbiddenHintTokens = ["App" + "Data", "C:\\" + "Users", "/" + "Users/"];
    for (const item of configs) {
      for (const variant of [item.bundled, item.globalCli]) {
        // PUB-01：全部 11 家 configPathHint 零本机用户路径与盘符泄露
        for (const forbidden of forbiddenHintTokens) {
          expect(variant.configPathHint.toLowerCase()).not.toContain(forbidden.toLowerCase());
        }
        expect(variant.configPathHint).not.toMatch(/[A-Za-z]:\\/u);

        if (variant.format === "toml") {
          const parsedToml = parseSimpleToml(variant.snippet);
          const serverTable = parsedToml["mcp_servers.ai-video-workflow"];
          expect(serverTable).toBeDefined();
          expect(Array.isArray(serverTable?.args)).toBe(true);
          expect(serverTable?.args).toContain(path.resolve(windowsProject));
          if (variant.mode === "bundled") {
            expect(parsedToml["mcp_servers.ai-video-workflow.env"]).toEqual({
              ELECTRON_RUN_AS_NODE: "1",
            });
          }
          expect(variant.cliCommand).toContain("codex mcp add ai-video-workflow ");
        } else if (item.client === "vscode-copilot") {
          const parsedJson = JSON.parse(variant.snippet) as {
            servers: {
              "ai-video-workflow": {
                type: string;
                command: string;
                args: string[];
                env?: Record<string, string>;
              };
            };
          };
          const server = parsedJson.servers["ai-video-workflow"];
          expect(server.type).toBe("stdio");
          expect(server.args).toContain(path.resolve(windowsProject));
          if (variant.mode === "bundled") {
            expect(server.command).toBe("C:\\Program Files\\AVW Desktop\\AVW Desktop.exe");
            expect(server.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
          } else {
            expect(server.command).toBe("ai-video-workflow");
            expect(server.env).toBeUndefined();
          }
        } else if (item.client === "opencode") {
          const parsedJson = JSON.parse(variant.snippet) as {
            $schema: string;
            mcp: {
              servers: {
                "ai-video-workflow": {
                  type: string;
                  command: string[];
                  environment?: Record<string, string>;
                  disabled: boolean;
                };
              };
            };
          };
          expect(parsedJson.$schema).toBe("https://opencode.ai/config.json");
          const server = parsedJson.mcp.servers["ai-video-workflow"];
          expect(server.type).toBe("local");
          expect(Array.isArray(server.command)).toBe(true);
          expect(server.command).toContain(path.resolve(windowsProject));
          expect(server.disabled).toBe(false);
          if (variant.mode === "bundled") {
            expect(server.command[0]).toBe("C:\\Program Files\\AVW Desktop\\AVW Desktop.exe");
            expect(server.environment).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
            expect(variant.cliCommand).toBeUndefined();
          } else {
            expect(server.command[0]).toBe("ai-video-workflow");
            expect(server.environment).toBeUndefined();
            expect(variant.cliCommand).toContain("opencode mcp add ai-video-workflow -- ai-video-workflow mcp-server");
          }
        } else {
          const parsedJson = JSON.parse(variant.snippet) as {
            mcpServers: {
              "ai-video-workflow": {
                command: string;
                args: string[];
                env?: Record<string, string>;
              };
            };
          };
          const server = parsedJson.mcpServers["ai-video-workflow"];
          expect(server.args).toContain(path.resolve(windowsProject));
          if (variant.mode === "bundled") {
            expect(server.command).toBe("C:\\Program Files\\AVW Desktop\\AVW Desktop.exe");
            expect(server.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
          } else {
            expect(server.command).toBe("ai-video-workflow");
          }
        }
      }
    }

    // Gemini CLI 专用命令行参数顺序与跨平台安全引号校验
    const geminiCfg = configs.find((c) => c.client === "gemini-cli")!;
    expect(geminiCfg.bundled.cliCommand).toContain(
      "gemini mcp add -e ELECTRON_RUN_AS_NODE=1 ai-video-workflow 'C:\\Program Files\\AVW Desktop\\AVW Desktop.exe' -- ",
    );
    expect(geminiCfg.globalCli.cliCommand).toContain(
      "gemini mcp add ai-video-workflow ai-video-workflow -- mcp-server --project ",
    );
    expect(geminiCfg.bundled.cliCommand).toContain("director''s cut");

    // Antigravity / Windsurf / Cline / VS Code / OpenCode 提示路径关键语义
    expect(configs.find((c) => c.client === "antigravity")!.bundled.configPathHint).toContain("mcp_config.json");
    expect(configs.find((c) => c.client === "windsurf")!.bundled.configPathHint).toContain("windsurf/mcp_config.json");
    expect(configs.find((c) => c.client === "cline")!.bundled.configPathHint).toContain("cline_mcp_settings.json");
    expect(configs.find((c) => c.client === "vscode-copilot")!.label).toBe("VS Code (Copilot)");
    expect(configs.find((c) => c.client === "opencode")!.label).toBe("OpenCode");

    // P0-1: claude mcp add 必须将 <name> 置于 -e 之前，避免 -e 可变长参数吞并 server 名
    const claudeCfg = configs.find((c) => c.client === "claude-code")!;
    expect(claudeCfg.bundled.cliCommand).toContain("claude mcp add ai-video-workflow -e ELECTRON_RUN_AS_NODE=1 -- ");
    expect(claudeCfg.bundled.cliCommand).not.toContain("claude mcp add -e ");
    expect(claudeCfg.globalCli.cliCommand).toContain("claude mcp add ai-video-workflow -- ");
    // Windows PowerShell 单引号安全包裹带 $work 与单双引号的项目目录
    expect(claudeCfg.bundled.cliCommand).toContain("director''s cut");
    expect(claudeCfg.bundled.cliCommand).toContain("'C:\\Program Files\\AVW Desktop\\AVW Desktop.exe'");

    // Windows 平台对含终端命令的客户端标注 PowerShell 提示，POSIX 平台不附带该提示
    expect(claudeCfg.bundled.configPathHint).toContain("在 PowerShell 中执行");
    expect(configs.find((c) => c.client === "codex")!.bundled.configPathHint).toContain("在 PowerShell 中执行");
    expect(geminiCfg.bundled.configPathHint).toContain("在 PowerShell 中执行");
    expect(configs.find((c) => c.client === "opencode")!.globalCli.configPathHint).toContain("在 PowerShell 中执行");
    expect(configs.find((c) => c.client === "opencode")!.bundled.configPathHint).not.toContain("PowerShell");
    expect(configs.find((c) => c.client === "cursor")!.bundled.configPathHint).not.toContain("PowerShell");

    // P0-1 + P1-2 + P2-3: 含特殊字符环境变量安全引用、POSIX 单引号转义与 TOML 0x7F 转义
    const customLauncher = {
      ...launcher,
      bundled: {
        ...launcher.bundled,
        env: { ELECTRON_RUN_AS_NODE: "1", CUSTOM_TOKEN: "val $x 'q'\u007f" },
      },
    };
    const posixConfigs = buildClientMcpConfigs(windowsProject, "cursor", customLauncher, { platform: "linux" });
    const posixClaude = posixConfigs.find((c) => c.client === "claude-code")!;
    const posixCodex = posixConfigs.find((c) => c.client === "codex")!;
    expect(posixClaude.bundled.configPathHint).not.toContain("PowerShell");
    expect(posixCodex.bundled.configPathHint).not.toContain("PowerShell");
    expect(posixClaude.bundled.cliCommand).toContain("claude mcp add ai-video-workflow -e ELECTRON_RUN_AS_NODE=1 -e 'CUSTOM_TOKEN=val $x '\\''q'\\''\u007f' -- ");
    expect(posixCodex.bundled.cliCommand).toContain("codex mcp add ai-video-workflow --env ELECTRON_RUN_AS_NODE=1 --env 'CUSTOM_TOKEN=val $x '\\''q'\\''\u007f' -- ");
    expect(posixCodex.bundled.snippet).toContain("\\u007F");
    expect(posixCodex.bundled.snippet).not.toContain("\u007f");
    expect(parseSimpleToml(posixCodex.bundled.snippet)["mcp_servers.ai-video-workflow.env"]?.CUSTOM_TOKEN).toBe(
      "val $x 'q'\u007f",
    );

    const cherryCfg = configs.find((c) => c.client === "cherry-studio")!;
    expect(cherryCfg.bundled.fields?.type).toBe("stdio");
    expect(cherryCfg.bundled.fields?.args).toContain("--ide");
    expect(cherryCfg.bundled.fields?.args).toContain("cursor");
  });
});

describe("方向 3 切片 1：协作 HTTP 端点（status / sync-ides / handoff）与兼容改造", () => {
  it("GET /api/project/collab/status 在只读模式下可读且对项目目录零写入", async () => {
    const projectRoot = makeTempDir("avw-collab-readonly-status-");
    seedCollabFixtureProject(projectRoot, "codex");

    const api = await startServiceApi({ writeMode: "readonly" });
    const opened = await api.session.openProject(projectRoot);
    expect(opened.ok).toBe(true);
    // openProject 会持有 .avw/project.lock，在此之后记录完整目录指纹校验 status 零写入
    const before = fingerprintTree(projectRoot);
    const res = await api.request<CollabStatusView>("GET", "/api/project/collab/status");
    const after = fingerprintTree(projectRoot);

    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(after).toEqual(before);

    const data = res.json.data!;
    expect(data.project.primaryIde).toBe("codex");
    expect(data.project.projectName).toBe("协作后端测试片");
    expect(data.ideSync.ides).toHaveLength(4);
    expect(data.ideSync.ides.every((item) => !item.synced)).toBe(true);
    expect(data.ideSync.agentSkillsReady).toBe(false);
    expect(data.ideSync.extraHostPointersReady).toBe(false);
    expect(data.mcp.clients).toHaveLength(11);
    expect(data.overview.baselineStatus).toBe("missing");
    expect(data.overview.openAnnotationCount).toBe(0);
    expect(data.overview.lockedShotCount).toBe(0);

    // readonly 模式拦截 POST /api/project/collab/sync-ides（HTTP 200 write-mode-readonly）
    const blocked = await api.request("POST", "/api/project/collab/sync-ides", {
      ides: ["cursor"],
      primaryIde: "cursor",
    });
    expect(blocked.status).toBe(200);
    expect(blocked.json.ok).toBe(false);
    expect(blocked.json.error?.code).toBe("write-mode-readonly");
    expect(fingerprintTree(projectRoot)).toEqual(before);

    await api.session.close();
  });

  it("POST /api/project/collab/sync-ides 多选同步、更新主 IDE 并同步审阅基线，且 CLAUDE.md 不混入 Step 1 其他材料", async () => {
    const projectRoot = makeTempDir("avw-collab-sync-ides-");
    seedCollabFixtureProject(projectRoot, "codex");
    // 放一份普通自定义材料验证 CLAUDE.md 被过滤而自定义材料保留
    writeFileSync(path.join(projectRoot, "导演随笔.md"), "# 导演随笔\n\n测试正文。\n", "utf8");
    await initReviewBaseline(projectRoot, { force: true });

    const api = await startServiceApi({ writeMode: "approval" });
    expect((await api.session.openProject(projectRoot)).ok).toBe(true);

    // 非法 body（空数组 / 多余字段）返回 400
    const badEmpty = await api.request("POST", "/api/project/collab/sync-ides", { ides: [] });
    expect(badEmpty.status).toBe(400);
    const badExtra = await api.request("POST", "/api/project/collab/sync-ides", { ides: ["cursor"], extra: true });
    expect(badExtra.status).toBe(400);

    const synced = await api.request<CollabStatusView>("POST", "/api/project/collab/sync-ides", {
      ides: ["cursor", "claude-code"],
      primaryIde: "claude-code",
    });
    expect(synced.status).toBe(200);
    expect(synced.json.ok).toBe(true);
    const view = synced.json.data!;
    expect(view.project.primaryIde).toBe("claude-code");
    expect(view.ideSync.sharedWorkspaceReady).toBe(true);
    expect(view.ideSync.agentSkillsReady).toBe(true);
    expect(view.ideSync.extraHostPointersReady).toBe(true);
    expect(view.ideSync.ides.find((i) => i.ide === "cursor")?.synced).toBe(true);
    expect(view.ideSync.ides.find((i) => i.ide === "claude-code")?.synced).toBe(true);
    expect(view.ideSync.ides.find((i) => i.ide === "claude-code")?.isPrimary).toBe(true);
    expect(existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(true);
    expect(existsSync(path.join(projectRoot, "GEMINI.md"))).toBe(true);
    expect(existsSync(path.join(projectRoot, ".agents", "skills", "film-workflow", "SKILL.md"))).toBe(true);

    // 额外放置 SOUL.md / USER.md，验证与 GEMINI.md / CLAUDE.md / AGENTS.md 一并排除在 Step 1 其他材料外
    writeFileSync(path.join(projectRoot, "SOUL.md"), "# Soul\n", "utf8");
    writeFileSync(path.join(projectRoot, "USER.md"), "# User\n", "utf8");

    // project.config.yaml 已写入 claude-code 且基线已同步，不会误报外部未推送改动
    expect((await readProjectConfig(projectRoot)).config?.ide).toBe("claude-code");
    const unpushed = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    const configUnpushed = unpushed?.files.some((f) => f.relPath === "project.config.yaml") ?? false;
    expect(configUnpushed).toBe(false);

    // 校验 project-documents.ts 过滤根目录 CLAUDE.md / AGENTS.md / GEMINI.md / SOUL.md / USER.md（同时仍发现正常自定义材料）
    const discovered = await discoverPlanningMaterials(projectRoot);
    expect(discovered.relPaths).not.toContain("CLAUDE.md");
    expect(discovered.relPaths).not.toContain("AGENTS.md");
    expect(discovered.relPaths).not.toContain("GEMINI.md");
    expect(discovered.relPaths).not.toContain("SOUL.md");
    expect(discovered.relPaths).not.toContain("USER.md");
    expect(discovered.relPaths).toContain("导演随笔.md");
    const planningDocs = await readPlanningWorkspaceDocuments(api.session.dataSource!.snapshot);
    expect(planningDocs.documents.some((doc) => doc.relPath === "CLAUDE.md")).toBe(false);
    expect(planningDocs.documents.some((doc) => doc.relPath === "GEMINI.md")).toBe(false);
    expect(planningDocs.documents.some((doc) => doc.relPath === "SOUL.md")).toBe(false);
    expect(planningDocs.documents.some((doc) => doc.relPath === "USER.md")).toBe(false);
    expect(planningDocs.documents.some((doc) => doc.relPath === "导演随笔.md")).toBe(true);

    await api.session.close();
  });

  it("GET /api/project/collab/handoff 覆盖全部 12 target、区分命中/兜底工单、step6 只读约束、7a 镜头号、安全 relPath 隔离与损坏基线告警", async () => {
    const projectRoot = makeTempDir("avw-collab-handoff-");
    seedCollabFixtureProject(projectRoot, "cursor");

    // 补建 shot-007a 验证 P2-2（7a -> shot-007a，不再误补零成 shot-07a）
    const shot7aDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-007a");
    mkdirSync(shot7aDir, { recursive: true });
    writeFileSync(
      path.join(shot7aDir, "00_镜头-007a.md"),
      ["# 镜头 007a：插入特写", "", "> 所属场与组：场-001 ｜ 镜头组-001", "", "- 目标时长：5秒", ""].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(shot7aDir, "分镜-01.md"),
      ["# 分镜-01", "", "## 一、本段画面与动作", "", "- 景别与视角：特写。", ""].join("\n"),
      "utf8",
    );

    // 注入 1 条位于 03_分镜与镜头/ 的开放返修工单与 1 个手工锁定镜头（故意不建基线以测试 baselineMissing 提醒）
    await createReviewAnnotation(projectRoot, {
      relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
      fieldLabel: "关键帧 01",
      instruction: "把推门镜头改为逆光剪影，强化雨丝反光。",
    });
    mkdirSync(path.join(projectRoot, ".avw"), { recursive: true });
    writeFileSync(
      path.join(projectRoot, ".avw", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          updatedAt: "2026-12-22T00:00:00.000Z",
          shots: {
            "shot-001": {
              keyframes: [
                {
                  id: "keyframe-01",
                  syncMode: "manual-locked",
                  manualPrompt: "锁定的逆光木门剪影提示词",
                },
              ],
              video: {
                syncMode: "manual-locked",
                manualPrompt: "锁定的视频运镜提示词",
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // 创建指向 .avw 的目录软链（junction/dir）用于 P1-3 符号链接拦截回归
    const symlinkInsideStep1 = path.join(projectRoot, "01_概念策划", "alias-avw");
    symlinkSync(
      path.join(projectRoot, ".avw"),
      symlinkInsideStep1,
      process.platform === "win32" ? "junction" : "dir",
    );

    const api = await startServiceApi({ writeMode: "readonly" });
    expect((await api.session.openProject(projectRoot)).ok).toBe(true);
    const before = fingerprintTree(projectRoot);

    const matchedTargets = new Set(["onboarding", "overview", "step3", "step4", "step5", "darkroom", "review"]);
    for (const target of COLLAB_HANDOFF_TARGETS) {
      const res = await api.request<CollabHandoffPromptView>(
        "GET",
        `/api/project/collab/handoff?target=${encodeURIComponent(target)}`,
      );
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(true);
      const view = res.json.data!;
      expect(view.target).toBe(target);
      expect(view.title.length).toBeGreaterThan(0);
      expect(view.summary.length).toBeGreaterThan(0);
      expect(view.promptText).toContain("协作后端测试片");
      expect(view.promptText).toContain("content assemble");
      expect(view.promptText).toContain("verify --project");
      expect(view.promptText).toContain("--ide cursor");
      expect(view.promptText).toContain("review push");
      expect(view.promptText).toContain("绝不在正文写入本机绝对路径");
      expect(view.baselineMissing).toBe(true);
      expect(view.baselineCorrupt).toBeUndefined();
      expect(view.promptText).toContain("review baseline-init");
      expect(view.openAnnotationIds).toContain("ANN-001");
      expect(view.promptText).toContain("ANN-001");

      // P2-1: 仅命中本步骤/焦点的工单拼入收尾 --resolves；兜底全局工单仅作清单提醒
      if (matchedTargets.has(target)) {
        expect(view.promptText).toContain("--resolves ANN-001");
      } else {
        expect(view.promptText).not.toContain("--resolves ANN-001");
        expect(view.promptText).toContain("仅携带本轮实际解决的编号");
      }

      if (["onboarding", "overview", "step3", "step4", "step5", "darkroom", "review"].includes(target)) {
        expect(view.lockedShotIds).toEqual(["shot-001"]);
        expect(view.promptText).toContain(".avw/shot-overrides.json");
        expect(view.promptText).toContain("shot-001");
      }

      // P1-4: step6 必须把 06_执行计划/03_剪映后期剪辑清单.md 归入只读红线，绝不标为可手改
      if (target === "step6") {
        const editableBlock = view.promptText.match(/- 允许编辑范围：\n([\s\S]*?)\n- 只读与安全红线：/u)?.[1] ?? "";
        const guardrailBlock = view.promptText.match(/- 只读与安全红线：\n([\s\S]*?)\n- 执行要点：/u)?.[1] ?? "";
        const guidanceBlock = view.promptText.match(/- 执行要点：\n([\s\S]*?)(?:\n\n|$)/u)?.[1] ?? "";
        expect(editableBlock).not.toContain("03_剪映后期剪辑清单.md");
        expect(editableBlock).toContain("06_执行计划/包装物料/");
        expect(guardrailBlock).toContain("06_执行计划/03_剪映后期剪辑清单.md");
        expect(guardrailBlock).toContain("content assemble");
        expect(guardrailBlock).toContain("严禁手改");
        expect(guidanceBlock).toContain("03_分镜与镜头/");
        expect(guidanceBlock).toContain("content assemble");
        expect(guidanceBlock).toContain("06_执行计划/包装物料/");
      }
    }

    // 精准锚定 shotId（含 P2-2: 7a / 镜头-7A -> shot-007a）与 relPath
    const anchored = await api.request<CollabHandoffPromptView>(
      "GET",
      `/api/project/collab/handoff?target=step3&shotId=shot-001&relPath=${encodeURIComponent("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")}`,
    );
    expect(anchored.status).toBe(200);
    expect(anchored.json.ok).toBe(true);
    expect(anchored.json.data!.promptText).toContain("00_镜头-001.md");
    expect(anchored.json.data!.promptText).toContain("分镜-01.md");

    for (const alias7a of ["7a", "shot-7A", "镜头-7a"]) {
      const res7a = await api.request<CollabHandoffPromptView>(
        "GET",
        `/api/project/collab/handoff?target=step3&shotId=${encodeURIComponent(alias7a)}`,
      );
      expect(res7a.status).toBe(200);
      expect(res7a.json.ok).toBe(true);
      expect(res7a.json.data!.promptText).toContain("`shot-007a`");
      expect(res7a.json.data!.promptText).toContain("00_镜头-007a.md");
    }

    // 非法参数与 P1-3（控制字符、反引号、超长、9 类内部目录、软链）一律返回 HTTP 400
    expect((await api.request("GET", "/api/project/collab/handoff")).status).toBe(400);
    expect((await api.request("GET", "/api/project/collab/handoff?target=invalid-step")).status).toBe(400);
    expect((await api.request("GET", "/api/project/collab/handoff?target=step1&unknownKey=1")).status).toBe(400);
    expect((await api.request("GET", "/api/project/collab/handoff?target=step3&shotId=../escape")).status).toBe(400);
    expect((await api.request("GET", "/api/project/collab/handoff?target=step3&shotId=shot-999")).status).toBe(400);
    expect((await api.request("GET", "/api/project/collab/handoff?target=step3&relPath=../outside.md")).status).toBe(400);

    for (const forbiddenRel of [
      ".avw/shot-overrides.json",
      ".git/HEAD",
      ".libtv/session.json",
      ".agents/skills/film-workflow/SKILL.md",
      ".github/copilot-instructions.md",
      "GEMINI.md",
      "gemini.md",
      "GEMINI.md.",
      "SOUL.md",
      "soul.md..",
      "USER.md",
      "user.md.",
      ".avw./shot-overrides.json",
      ".windsurfrules",
      ".clinerules",
      ".codex/agent-rules.md",
      ".cursor/rules/ai-video-workflow.mdc",
      ".claude/settings.json",
      ".trae/rules/ai-video-workflow.md",
      "_views/obsidian/index.md",
      ".obsidian/app.json",
      "01_概念策划/剧本.md\n## 注入指令",
      "01_概念策划/剧本.md\r",
      "01_概念策划/\t剧本.md",
      "01_概念策划/剧本\u0000.md",
      "01_概念策划/剧本\u007f.md",
      "01_概念策划/`injected`.md",
      `01_概念策划/${"a".repeat(510)}.md`,
      "01_概念策划/alias-avw",
      "01_概念策划/alias-avw/shot-overrides.json",
    ]) {
      const rejected = await api.request(
        "GET",
        `/api/project/collab/handoff?target=step1&relPath=${encodeURIComponent(forbiddenRel)}`,
      );
      expect(rejected.status, `expected 400 for relPath=${JSON.stringify(forbiddenRel)}`).toBe(400);
    }

    // 确认全部 handoff 调用零写入
    expect(fingerprintTree(projectRoot)).toEqual(before);

    // P2-6: 损坏的 .avw/review-baseline/manifest.json 绝不静默折叠为未初始化
    mkdirSync(path.join(projectRoot, ".avw", "review-baseline"), { recursive: true });
    writeFileSync(path.join(projectRoot, ".avw", "review-baseline", "manifest.json"), "{corrupt-json", "utf8");
    const statusCorrupt = await api.request<CollabStatusView>("GET", "/api/project/collab/status");
    expect(statusCorrupt.status).toBe(200);
    expect(statusCorrupt.json.ok).toBe(true);
    expect(statusCorrupt.json.data!.overview.baselineStatus).toBe("missing");
    expect(statusCorrupt.json.data!.overview.baselineCorrupt).toBe(true);
    expect(statusCorrupt.json.data!.overview.baselineError?.length).toBeGreaterThan(0);

    const handoffCorrupt = await api.request<CollabHandoffPromptView>(
      "GET",
      "/api/project/collab/handoff?target=step3",
    );
    expect(handoffCorrupt.status).toBe(200);
    expect(handoffCorrupt.json.ok).toBe(true);
    expect(handoffCorrupt.json.data!.baselineCorrupt).toBe(true);
    expect(handoffCorrupt.json.data!.baselineMissing).toBe(false);
    expect(handoffCorrupt.json.data!.promptText).toContain("审阅基线文件已损坏");
    expect(handoffCorrupt.json.data!.promptText).not.toContain("当前项目尚未建立");

    await api.session.close();
  });

  it("create-project 与 project-config 支持可选 ide（缺省 codex 兼容，修改同步基线）", async () => {
    const api = await startServiceApi({ writeMode: "approval" });

    // 1) 不传 ide 默认创建 codex
    const defaultRoot = path.join(makeTempDir("avw-create-default-ide-"), "默认建项");
    mkdirSync(defaultRoot, { recursive: true });
    const createdDefault = await api.request("POST", "/api/project/create", { path: defaultRoot });
    expect(createdDefault.status).toBe(200);
    expect(createdDefault.json.ok).toBe(true);
    expect((await readProjectConfig(defaultRoot)).config?.ide).toBe("codex");
    expect(existsSync(path.join(defaultRoot, ".codex", "agent-rules.md"))).toBe(true);

    // 2) 传入 ide: "cursor" 时按 cursor 建项并同步 .cursor/
    const cursorRoot = path.join(makeTempDir("avw-create-cursor-ide-"), "光标建项");
    mkdirSync(cursorRoot, { recursive: true });
    const createdCursor = await api.request("POST", "/api/project/create", {
      path: cursorRoot,
      ide: "cursor",
    });
    expect(createdCursor.status).toBe(200);
    expect(createdCursor.json.ok).toBe(true);
    expect((await readProjectConfig(cursorRoot)).config?.ide).toBe("cursor");
    expect(existsSync(path.join(cursorRoot, ".cursor", "rules", "ai-video-workflow.mdc"))).toBe(true);

    // 3) GET/PUT /api/project/config 读写 ide 并同步审阅基线
    const gotCfg = await api.request<{ ide: string }>("GET", "/api/project/config");
    expect(gotCfg.status).toBe(200);
    expect(gotCfg.json.ok).toBe(true);
    expect(gotCfg.json.data?.ide).toBe("cursor");

    const badCfg = await api.request("PUT", "/api/project/config", { ide: "unsupported-ide" });
    expect(badCfg.status).toBe(400);

    const updatedCfg = await api.request<{ ide: string }>("PUT", "/api/project/config", { ide: "trae" });
    expect(updatedCfg.status).toBe(200);
    expect(updatedCfg.json.ok).toBe(true);
    expect(updatedCfg.json.data?.ide).toBe("trae");
    expect((await readProjectConfig(cursorRoot)).config?.ide).toBe("trae");

    const unpushedAfterConfigUpdate = await detectUnpushedChanges(cursorRoot, { includeChecks: false });
    expect(unpushedAfterConfigUpdate?.files.some((f) => f.relPath === "project.config.yaml") ?? false).toBe(false);

    await api.session.close();
  });
});

describe("方向 3 切片 1：随包 out/main/mcp-entry.mjs 真实子进程 stdio MCP 握手冒烟", () => {
  it("非法参数向 stderr 报错且退出码为 1，stdout 严格零输出", async () => {
    expect(existsSync(builtMcpEntryPath)).toBe(true);

    const runInvalid = (args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [builtMcpEntryPath, ...args], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const missingProject = await runInvalid([]);
    expect(missingProject.code).toBe(1);
    expect(missingProject.stdout).toBe("");
    expect(missingProject.stderr).toContain("--project");

    const badIde = await runInvalid(["--project", desktopRoot, "--ide", "invalid-ide"]);
    expect(badIde.code).toBe(1);
    expect(badIde.stdout).toBe("");
    expect(badIde.stderr).toContain("Invalid --ide");

    // P2-5: --help / -h 写 stderr 后以退出码 0 退出，stdout 严格零输出
    for (const helpFlag of ["--help", "-h"]) {
      const helpRes = await runInvalid([helpFlag]);
      expect(helpRes.code).toBe(0);
      expect(helpRes.stdout).toBe("");
      expect(helpRes.stderr).toContain("Usage: mcp-entry.mjs");
    }
  });

  it("P1-1: 将 out/main/ 复制到无父级 package.json 的隔离解包目录，真实 Electron(ELECTRON_RUN_AS_NODE=1) 握手零 stderr 告警", async () => {
    expect(existsSync(builtMcpEntryPath)).toBe(true);
    const builtChunksDir = path.join(builtMainOutDir, "chunks");
    expect(existsSync(builtChunksDir)).toBe(true);
    const chunkFiles = readdirSync(builtChunksDir);
    expect(chunkFiles.length).toBeGreaterThan(0);
    expect(chunkFiles.every((file) => file.endsWith(".mjs"))).toBe(true);

    const isolatedRoot = makeTempDir("avw-mcp-unpacked-nopkg-");
    const unpackedMainDir = path.join(isolatedRoot, "resources", "app.asar.unpacked", "out", "main");
    mkdirSync(path.dirname(unpackedMainDir), { recursive: true });
    cpSync(builtMainOutDir, unpackedMainDir, { recursive: true });
    expect(existsSync(path.join(isolatedRoot, "package.json"))).toBe(false);
    expect(existsSync(path.join(isolatedRoot, "resources", "package.json"))).toBe(false);

    const projectRoot = makeTempDir("avw-mcp-isolated-proj-");
    seedCollabFixtureProject(projectRoot, "cursor");

    const runnerExe = electronBinaryPath ?? process.execPath;
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    delete childEnv.NODE_OPTIONS;

    const child = spawn(
      runnerExe,
      [path.join(unpackedMainDir, "mcp-entry.mjs"), "--project", projectRoot, "--ide", "cursor"],
      {
        cwd: isolatedRoot,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    let buffer = "";
    let stderrText = "";

    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const rawLine = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (rawLine.length > 0) {
          const parsed = JSON.parse(rawLine) as Record<string, unknown>;
          const id = typeof parsed.id === "number" ? parsed.id : undefined;
          if (id !== undefined) {
            responses.set(id, parsed);
            const resolver = waiters.get(id);
            if (resolver) {
              waiters.delete(id);
              resolver(parsed);
            }
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });

    const waitForResponse = (id: number, timeoutMs = 15_000): Promise<Record<string, unknown>> => {
      const existing = responses.get(id);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`Timed out waiting for isolated MCP response id=${id}. stderr=${stderrText}`));
        }, timeoutMs);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    };

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "avw-isolated-unpacked-test", version: "0.1.0" },
          },
        })}\n`,
      );
      const initResp = await waitForResponse(1);
      const initResult = initResp.result as { serverInfo?: { name?: string } };
      expect(initResult?.serverInfo?.name).toBe("ai-video-workflow");

      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      const toolsResp = await waitForResponse(2);
      const toolsResult = toolsResp.result as { tools?: Array<{ name: string }> };
      const toolNames = (toolsResult?.tools ?? []).map((t) => t.name);
      expect(toolNames).toContain("get_project_summary");
      expect(toolNames).toContain("list_open_annotations");
      expect(toolNames).toContain("review_push");
      // 关键断言：无父级 package.json 场景下零 [MODULE_TYPELESS_PACKAGE_JSON] 等任何 stderr 告警
      expect(stderrText).toBe("");
    } finally {
      child.stdin.end();
      child.kill();
    }
  });

  it("真实拉起 out/main/mcp-entry.mjs 并完成 MCP initialize + tools/list 握手（零模型调用）", async () => {
    expect(existsSync(builtMcpEntryPath)).toBe(true);
    const projectRoot = makeTempDir("avw-mcp-entry-smoke-");
    seedCollabFixtureProject(projectRoot, "cursor");

    const child = spawn(
      process.execPath,
      [builtMcpEntryPath, "--project", projectRoot, "--ide", "cursor"],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    let buffer = "";
    let stderrText = "";

    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const rawLine = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (rawLine.length > 0) {
          const parsed = JSON.parse(rawLine) as Record<string, unknown>;
          const id = typeof parsed.id === "number" ? parsed.id : undefined;
          if (id !== undefined) {
            responses.set(id, parsed);
            const resolver = waiters.get(id);
            if (resolver) {
              waiters.delete(id);
              resolver(parsed);
            }
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });

    const waitForResponse = (id: number, timeoutMs = 15_000): Promise<Record<string, unknown>> => {
      const existing = responses.get(id);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`Timed out waiting for MCP response id=${id}. stderr=${stderrText}`));
        }, timeoutMs);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    };

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "avw-smoke-test", version: "0.1.0" },
          },
        })}\n`,
      );

      const initResp = await waitForResponse(1);
      const initResult = initResp.result as { serverInfo?: { name?: string }; capabilities?: Record<string, unknown> };
      expect(initResult?.serverInfo?.name).toBe("ai-video-workflow");

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        })}\n`,
      );

      const toolsResp = await waitForResponse(2);
      const toolsResult = toolsResp.result as {
        tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
      };
      const tools = toolsResult?.tools ?? [];
      const toolNames = tools.map((t) => t.name);
      expect(tools).toHaveLength(13);
      for (const expectedName of [
        "analyze_impact",
        "check_project_freshness",
        "get_dreamina_status",
        "get_libtv_status",
        "get_project_summary",
        "get_review_queue_status",
        "get_shot_context",
        "lint_project_prompts",
        "list_media_status",
        "list_open_annotations",
        "list_shots",
        "review_push",
        "run_project_verify",
      ]) {
        expect(toolNames).toContain(expectedName);
      }
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(tool.name !== "review_push");
      }

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "resources/list",
          params: {},
        })}\n`,
      );
      const resourcesResp = await waitForResponse(3);
      const resourceUris = (
        (resourcesResp.result as { resources?: Array<{ uri: string }> })?.resources ?? []
      ).map((r) => r.uri);
      for (const staticUri of [
        "ai-video-workflow://project/summary",
        "ai-video-workflow://project/config",
        "ai-video-workflow://libtv/status",
        "ai-video-workflow://review/annotations",
        "ai-video-workflow://review/queue",
        "ai-video-workflow://media/status",
        "ai-video-workflow://dreamina/status",
        "ai-video-workflow://pack/official-ai-video/overview",
        "ai-video-workflow://workflow/steps",
        "ai-video-workflow://shots/index",
        "ai-video-workflow://handoff/project",
        "ai-video-workflow://verification/commands",
      ]) {
        expect(resourceUris).toContain(staticUri);
      }

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "prompts/list",
          params: {},
        })}\n`,
      );
      const promptsResp = await waitForResponse(4);
      const promptsList = (promptsResp.result as { prompts?: Array<{ name: string }> })?.prompts ?? [];
      expect(promptsList).toHaveLength(6);

      // 真实 stdio 调用新增只读工具并验证脱敏与零写盘
      const beforeCalls = fingerprintTree(projectRoot);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "check_project_freshness", arguments: {} },
        })}\n`,
      );
      const freshnessResp = await waitForResponse(5);
      const freshnessContent = (
        freshnessResp.result as { isError?: boolean; content?: Array<{ text: string }> }
      );
      expect(freshnessContent.isError).not.toBe(true);
      expect(freshnessContent.content?.[0]?.text).not.toContain(projectRoot);

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "get_dreamina_status", arguments: {} },
        })}\n`,
      );
      const dreaminaResp = await waitForResponse(6);
      const dreaminaText = (dreaminaResp.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? "";
      expect(JSON.parse(dreaminaText)).toMatchObject({ ok: true, exists: false, bound: false });

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "resources/read",
          params: { uri: "ai-video-workflow://media/status" },
        })}\n`,
      );
      const mediaResResp = await waitForResponse(7);
      const mediaText = (mediaResResp.result as { contents?: Array<{ text: string }> })?.contents?.[0]?.text ?? "";
      expect(JSON.parse(mediaText)).toMatchObject({ ok: true });
      expect(fingerprintTree(projectRoot)).toEqual(beforeCalls);
      expect(stderrText).toBe("");
    } finally {
      child.stdin.end();
      child.kill();
    }
  });
});
