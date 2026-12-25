import fs from "fs-extra";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { build } from "tsup";
import { afterEach, describe, expect, test } from "vitest";
import { CliUserError } from "../src/lib/cli-errors.js";
import { LibTvApiClient } from "../src/lib/libtv/api.js";
import { writeLibTvCredentials } from "../src/lib/libtv/credentials.js";
import { HttpLibTvBackend, requireLocalLibtvBinary, resolveLocalLibtvBinaryPath } from "../src/lib/libtv/http-backend.js";
import { writeState, writeBinding } from "../src/lib/libtv/project-binding.js";
import type { LibTvState } from "../src/lib/libtv/types.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const runningServers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    runningServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function buildCliToTemp(cliRoot: string): Promise<string> {
  const outDir = path.join(cliRoot, "dist-libtv-test");
  await fs.remove(outDir);
  tempRoots.push(outDir);
  await build({
    cwd: cliRoot,
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    outDir,
    silent: true,
    target: "es2022",
    tsconfig: "tsconfig.json"
  } as any);
  return path.join(outDir, "index.js");
}

async function runCli(entry: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [entry, ...args]);
}

// Runs the CLI with an immediately closed stdin (EOF) so default-usage node
// commands finish their stdin read instead of waiting on an open pipe.
function runCliWithClosedStdin(entry: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.stdin.end();
    child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
  });
}

describe("libtv CLI", () => {
  test("--version is exposed", { timeout: 20000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const result = await runCli(entry, ["--version"]);
    expect(result.stdout.trim()).toBe("0.1.0");
  });

  test("libtv plan prints official example asset plan", { timeout: 20000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const exampleRoot = path.join(repoRoot, "examples", "官方示例-云上早市");
    const entry = await buildCliToTemp(cliRoot);
    const result = await runCli(entry, ["libtv", "--mock", "plan", "--project", exampleRoot]);
    expect(result.stdout).toContain("锚点素材：6");
    expect(result.stdout).toContain("关键帧图片：3");
    expect(result.stdout).toContain("视频：3");
  });

  test("libtv review and refine work with mock backend", { timeout: 20000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-libtv-cli-refine-"));
    tempRoots.push(projectRoot);
    const state: LibTvState = {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "中文提示词",
          referenceTokens: [],
          nodeId: "i-keyframe-1",
          status: "pending-approval"
        }
      ],
      videos: [],
      updatedAt: new Date().toISOString()
    };
    await writeState(projectRoot, state);
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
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
        "  format_version: 1"
      ].join("\n"),
      "utf8"
    );
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(path.join(shotDir, "00_镜头-001.md"), "# 镜头 001\n\n- 观看顺序：1\n- 目标时长：15 秒\n", "utf8");
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别**：中景",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：抬手",
        "",
        "```text",
        "中文提示词",
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：中景。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    const review = await runCli(entry, [
      "libtv", "--mock", "review", "group-001/shot-001/keyframe-01",
      "--project", projectRoot, "--decision", "refine", "--feedback", "手部需要调整"
    ]);
    expect(review.stdout).toContain("已记录");

    const refine = await runCli(entry, [
      "libtv", "--mock", "refine", "group-001/shot-001/keyframe-01",
      "--project", projectRoot, "--base", "first", "--instruction", "只修手", "--allow-generation"
    ]);
    expect(refine.stdout).toContain("已创建精修节点");

    const refine2 = await runCli(entry, [
      "libtv", "--mock", "refine", "group-001/shot-001/keyframe-01",
      "--project", projectRoot, "--base", "current", "--instruction", "继续修", "--allow-generation"
    ]);
    expect(refine2.stdout).toContain("已创建精修节点");

    const readState = await import("../src/lib/libtv/project-binding.js");
    const updated = await readState.readState(projectRoot);
    expect(updated?.keyframes[0]?.refineRounds).toHaveLength(2);
    const [r1, r2] = updated?.keyframes[0]?.refineRounds ?? [];
    expect(r1?.refineNodeId).toBeTruthy();
    expect(r2?.refineNodeId).toBeTruthy();
    expect(r1?.refineNodeId).not.toBe(r2?.refineNodeId);
    expect(r2?.baseNodeId).toBe(r1?.refineNodeId);

    const impact = await runCli(entry, [
      "impact", "--project", projectRoot, "--image", r2?.refineNodeId ?? ""
    ]);
    expect(impact.stdout).toContain("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    expect(impact.stdout).toContain("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    expect(impact.stdout).not.toContain("undefined");
  });
  test("libtv apply requires --allow-generation for keyframe generation", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-libtv-cli-apply-"));
    tempRoots.push(projectRoot);
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const cfgBase = (await fs.readFile(cfgPath, "utf8")).replace(/^libtv:\r?\n(?:[ \t]+.*\r?\n?)*/mu, "").trimEnd();
    await fs.writeFile(
      cfgPath,
      `${cfgBase}\nlibtv:\n  image_model: mj-v8.2\n  video_model: star-video2\n  concurrency: 2\n`,
      "utf8"
    );
    await writeBinding(projectRoot, { projectUuid: "mock-project" });

    // I6：缺 --allow-generation 的门禁在鉴权之前直接报错退出，不再「提示后空跑」。
    let denied: { code?: number | null; stdout?: string; stderr?: string } = {};
    try {
      await runCli(entry, ["libtv", "--mock", "apply", "--project", projectRoot, "--only", "keyframes"]);
      throw new Error("Expected apply without --allow-generation to fail");
    } catch (error) {
      denied = error as { code?: number | null; stdout?: string; stderr?: string };
      expect(denied.code).not.toBe(0);
    }
    expect(denied.stderr).toContain("--allow-generation");

    const executed = await runCli(entry, [
      "libtv", "--mock", "apply", "--project", projectRoot, "--only", "keyframes",
      "--allow-generation", "--poll-interval", "1", "--timeout", "5000"
    ]);
    expect(executed.stdout).toContain("生成关键帧");
    expect(executed.stdout).toContain("成功");
  });

  test("libtv apply gate fires before credential loading (I6)", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-libtv-cli-gate-"));
    tempRoots.push(projectRoot);
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const cfgBase = (await fs.readFile(cfgPath, "utf8")).replace(/^libtv:\r?\n(?:[ \t]+.*\r?\n?)*/mu, "").trimEnd();
    await fs.writeFile(
      cfgPath,
      `${cfgBase}\nlibtv:\n  image_model: mj-v8.2\n  video_model: star-video2\n  concurrency: 2\n`,
      "utf8"
    );
    await writeBinding(projectRoot, { projectUuid: "mock-project" });

    // LIBTV_CONFIG_DIR 指向空目录：没有可用凭据。缺 --allow-generation 时应先报门禁
    // 而不是凭据错误（门禁文案本身可验证）；带旗标时才走到凭据加载并报凭据错误。
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-empty-credentials-"));
    tempRoots.push(emptyConfigDir);
    const env: NodeJS.ProcessEnv = { ...process.env, LIBTV_CONFIG_DIR: emptyConfigDir };

    const gateFailure = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [entry, "libtv", "apply", "--project", projectRoot, "--only", "keyframes"], {
        env,
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(gateFailure.code).not.toBe(0);
    expect(gateFailure.stderr).toContain("--allow-generation");
    expect(gateFailure.stderr).not.toContain("凭据");

    const credentialFailure = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [entry, "libtv", "apply", "--project", projectRoot, "--only", "keyframes", "--allow-generation"],
        { env, stdio: ["pipe", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(credentialFailure.code).not.toBe(0);
    expect(credentialFailure.stderr).toContain("未找到 LibTV 登录凭据");
    expect(credentialFailure.stderr).not.toContain("--allow-generation");
  });

  test("libtv project delete refuses to run without --yes in non-interactive mode", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);

    const denied = await (async () => {
      try {
        await runCli(entry, ["libtv", "--mock", "project", "delete", "mock-project"]);
      } catch (error) {
        const failed = error as { code?: number | null; stdout?: string; stderr?: string };
        expect(failed.code).not.toBe(0);
        return { stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
      }
      throw new Error("Expected project delete without --yes to fail");
    })();
    expect(denied.stderr).toContain("破坏性操作");
    expect(denied.stderr).toContain("--yes");
    expect(denied.stderr).toContain("mock-project");
    expect(denied.stdout).not.toContain("已删除项目");
    expect(denied.stderr).not.toMatch(/^\s+at /m);
    expect(denied.stderr).not.toContain("node:internal");

    const confirmed = await runCli(entry, ["libtv", "--mock", "project", "delete", "mock-project", "--yes"]);
    expect(confirmed.stdout).toContain("已删除项目 mock-project");
  });

  test("libtv node create and group create --run require --allow-generation", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);

    async function runExpectFailure(args: string[]): Promise<{ stdout: string; stderr: string }> {
      try {
        await runCli(entry, args);
      } catch (error) {
        const failed = error as { code?: number | null; stdout?: string; stderr?: string };
        expect(failed.code).not.toBe(0);
        return { stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
      }
      throw new Error(`Expected command to fail: ${args.join(" ")}`);
    }

    const nodeDenied = await runExpectFailure([
      "libtv", "--mock", "node", "create", "测试图节点", "-t", "image", "--prompt", "测试提示词",
      "-p", "mock-project", "-r"
    ]);
    expect(nodeDenied.stderr).toContain("--allow-generation");
    expect(nodeDenied.stdout).not.toContain("nodeKey");
    expect(nodeDenied.stderr).not.toMatch(/^\s+at /m);

    const nodeAllowed = await runCli(entry, [
      "libtv", "--mock", "node", "create", "测试图节点", "-t", "image", "--prompt", "测试提示词",
      "-p", "mock-project", "-r", "--allow-generation"
    ]);
    expect(nodeAllowed.stdout).toContain("nodeKey");

    const nodeNoRun = await runCli(entry, [
      "libtv", "--mock", "node", "create", "免生成节点", "-t", "image", "--prompt", "测试提示词",
      "-p", "mock-project"
    ]);
    expect(nodeNoRun.stdout).toContain("nodeKey");

    const nodeDefaultDenied = await runExpectFailure([
      "libtv", "--mock", "node", "免生成节点", "--prompt", "更新提示词", "-p", "mock-project", "-r"
    ]);
    expect(nodeDefaultDenied.stderr).toContain("--allow-generation");
    expect(nodeDefaultDenied.stderr).not.toContain("未找到节点");
    expect(nodeDefaultDenied.stderr).not.toMatch(/^\s+at /m);

    const nodeDefaultAllowed = await runCliWithClosedStdin(entry, [
      "libtv", "--mock", "node", "免生成节点", "--prompt", "更新提示词", "-p", "mock-project",
      "-r", "--allow-generation"
    ]);
    // The gate has passed: the failure now comes from node lookup, not from the gate.
    expect(nodeDefaultAllowed.code).not.toBe(0);
    expect(nodeDefaultAllowed.stderr).toContain("未找到节点");
    expect(nodeDefaultAllowed.stderr).not.toContain("--allow-generation");

    const groupDenied = await runExpectFailure([
      "libtv", "--mock", "group", "create", "测试分组", "-p", "mock-project", "-r"
    ]);
    expect(groupDenied.stderr).toContain("--allow-generation");
    expect(groupDenied.stdout).not.toContain('"id"');
    expect(groupDenied.stderr).not.toMatch(/^\s+at /m);

    const groupAllowed = await runCli(entry, [
      "libtv", "--mock", "group", "create", "测试分组", "-p", "mock-project", "-r", "--allow-generation"
    ]);
    expect(groupAllowed.stdout).toContain('"id"');

    const groupNoRun = await runCli(entry, [
      "libtv", "--mock", "group", "create", "免生成分组", "-p", "mock-project"
    ]);
    expect(groupNoRun.stdout).toContain('"id"');
  });

  test("libtv upload/download missing local binary throws CliUserError without remote install scripts", { timeout: 30000 }, async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-no-bin-home-"));
    const emptyPathDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-no-bin-path-"));
    tempRoots.push(fakeHome, emptyPathDir);

    expect(resolveLocalLibtvBinaryPath({ PATH: emptyPathDir }, fakeHome)).toBeUndefined();
    expect(() => requireLocalLibtvBinary({ PATH: emptyPathDir }, fakeHome)).toThrow(CliUserError);
    expect(() => requireLocalLibtvBinary({ PATH: emptyPathDir }, fakeHome)).toThrow(/LIBTV_CLI_BINARY/);

    const missingExplicit = path.join(fakeHome, "missing-libtv.exe");
    expect(() => requireLocalLibtvBinary({ LIBTV_CLI_BINARY: missingExplicit, PATH: emptyPathDir }, fakeHome)).toThrow(CliUserError);
    expect(() => requireLocalLibtvBinary({ LIBTV_CLI_BINARY: missingExplicit, PATH: emptyPathDir }, fakeHome)).toThrow(/LIBTV_CLI_BINARY/);

    const validExplicit = path.join(fakeHome, process.platform === "win32" ? "custom-libtv.exe" : "custom-libtv");
    await fs.writeFile(validExplicit, "stub", "utf8");
    expect(resolveLocalLibtvBinaryPath({ LIBTV_CLI_BINARY: validExplicit, PATH: emptyPathDir }, fakeHome)).toBe(validExplicit);

    const pathBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-bin-on-path-"));
    tempRoots.push(pathBinDir);
    const binOnPath = path.join(pathBinDir, process.platform === "win32" ? "libtv.exe" : "libtv");
    await fs.writeFile(binOnPath, "stub", "utf8");
    expect(resolveLocalLibtvBinaryPath({ PATH: pathBinDir }, fakeHome)).toBe(binOnPath);

    // Local 127.0.0.1 HTTP stub: verifies `HttpLibTvBackend.uploadAsset` and `libtv download --without-ai-watermark`
    // throw clear guidance when no local libtv binary exists (without calling any remote install script).
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            projectMeta: { uuid: "mock-project", name: "Mock" },
            nodeList: [
              {
                nodeKey: "node-1",
                type: 2,
                name: "node-1",
                data: JSON.stringify({ url: ["http://127.0.0.1/mock-image.png"] })
              }
            ],
            connectionList: []
          }
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    runningServers.push(server);
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const prevBinary = process.env.LIBTV_CLI_BINARY;
    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    try {
      delete process.env.LIBTV_CLI_BINARY;
      process.env.PATH = emptyPathDir;
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;

      const backend = new HttpLibTvBackend(
        new LibTvApiClient({
          accountBaseUrl: baseUrl,
          canvasBaseUrl: baseUrl,
          allowInsecureLocalHttp: true,
          credentials: { usertoken: "stub-token", useruuid: "", webid: "" }
        })
      );
      await expect(
        backend.uploadAsset({
          projectUuid: "mock-project",
          nodeName: "anchor",
          filePath: path.join(fakeHome, "anchor.png"),
          kind: "image"
        })
      ).rejects.toThrow(/LIBTV_CLI_BINARY/);
    } finally {
      if (prevBinary === undefined) delete process.env.LIBTV_CLI_BINARY;
      else process.env.LIBTV_CLI_BINARY = prevBinary;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }

    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-download-out-"));
    const fakeCredsDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-download-creds-"));
    tempRoots.push(outDir, fakeCredsDir);
    await fs.writeJson(path.join(fakeCredsDir, "credentials.json"), {
      usertoken: "stub-token",
      useruuid: "stub-user-uuid"
    });

    const downloadEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LIBTV_CONFIG_DIR: fakeCredsDir,
      LIBTV_TOKEN: "stub-token",
      LIBTV_API_BASE_URL: baseUrl,
      LIBTV_CANVAS_API_BASE_URL: baseUrl,
      LIBTV_ALLOW_INSECURE_LOCAL_HTTP: "1",
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      PATH: emptyPathDir
    };
    delete downloadEnv.LIBTV_CLI_BINARY;

    const downloadResult = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [entry, "libtv", "download", "-p", "mock-project", "-n", "node-1", "-o", outDir, "--without-ai-watermark"],
        { env: downloadEnv, stdio: ["pipe", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.stdin.end();
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(downloadResult.code).not.toBe(0);
    expect(downloadResult.stderr).toContain("手动安装");
    expect(downloadResult.stderr).toContain("LIBTV_CLI_BINARY");
    expect(downloadResult.stderr).not.toMatch(/^\s+at /m);
  });

  test("writeLibTvCredentials writes credentials with mode 0o600", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-creds-mode-"));
    tempRoots.push(configDir);
    const prevConfigDir = process.env.LIBTV_CONFIG_DIR;
    process.env.LIBTV_CONFIG_DIR = configDir;
    try {
      const credsPath = await writeLibTvCredentials("test-secret-token", { useruuid: "u-1" });
      const written = (await fs.readJson(credsPath)) as { usertoken?: string; useruuid?: string };
      expect(written.usertoken).toBe("test-secret-token");
      expect(written.useruuid).toBe("u-1");
      if (process.platform !== "win32") {
        const st = await fs.stat(credsPath);
        expect(st.mode & 0o777).toBe(0o600);
      }
    } finally {
      if (prevConfigDir === undefined) delete process.env.LIBTV_CONFIG_DIR;
      else process.env.LIBTV_CONFIG_DIR = prevConfigDir;
    }
  });

  test("libtv verify (local) and libtv apply --dry-run do not require credentials", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-nocreds-"));
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-libtv-nocreds-cfg-"));
    tempRoots.push(projectRoot, emptyConfigDir);
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
    await writeBinding(projectRoot, { projectUuid: "mock-project" });
    const env: NodeJS.ProcessEnv = { ...process.env, LIBTV_CONFIG_DIR: emptyConfigDir };
    delete env.LIBTV_TOKEN;
    delete env.LIBTV_USER_UUID;

    const run = (args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [entry, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        child.stdin.end();
        child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
      });

    const dryRunRes = await run(["libtv", "apply", "--dry-run", "--project", projectRoot]);
    expect(dryRunRes.code).toBe(0);
    expect(dryRunRes.stdout).toContain("[dry-run]");
    expect(dryRunRes.stderr).not.toContain("未找到 LibTV 登录凭据");

    const verifyRes = await run(["libtv", "verify", "--project", projectRoot]);
    expect(verifyRes.stderr).not.toContain("未找到 LibTV 登录凭据");
    expect(verifyRes.stdout + verifyRes.stderr).not.toContain("未找到 LibTV 登录凭据");
  });

  test("media prune cancels cleanly on confirm=false and parsePositiveInteger rejects 0", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);
    const { pathToFileURL } = await import("node:url");
    const { createProject } = await import("../src/lib/init.js");
    const { mediaFileSha256, writeMediaRecord } = await import("../src/lib/media-records.js");

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-cli-safety-"));
    tempRoots.push(root);
    await createProject({
      targetRoot: root,
      projectName: "prune-cancel",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const projectRoot = path.join(root, "prune-cancel");
    const mediaDir = "02_世界设定/_媒体/角色";
    const fileName = "角色-001_三视图_v001_c01.png";
    const filePath = path.join(projectRoot, mediaDir, fileName);
    await fs.outputFile(filePath, "rejected-bytes");
    await writeMediaRecord(projectRoot, {
      identity: { category: "character", objectId: "角色-001", purpose: "三视图", mediaDir },
      displayName: "角色-001 三视图",
      source: "generated",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "rejected",
          selected: false,
          bytes: "rejected-bytes".length,
          sha256: mediaFileSha256("rejected-bytes"),
          mediaDir
        }
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    // Simulate TTY Enter (default false) on bundled CLI entrypoint.
    const harness = [
      'Object.defineProperty(process.stdin, "isTTY", { value: true });',
      'Object.defineProperty(process.stdout, "isTTY", { value: true });',
      'process.stdin.setRawMode = () => process.stdin;',
      'process.argv = [process.execPath, process.env.AVW_ENTRY, "media", "prune", "--project", process.env.AVW_PROJECT];',
      'const mod = import(process.env.AVW_ENTRY_URL);',
      'setTimeout(() => { process.stdin.emit("data", Buffer.from("\\r")); }, 80);',
      'await mod;'
    ].join("\n");
    const cancelRes = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", harness], {
        env: {
          ...process.env,
          AVW_ENTRY: entry,
          AVW_ENTRY_URL: pathToFileURL(entry).href,
          AVW_PROJECT: projectRoot
        },
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(cancelRes.code).toBe(0);
    expect(cancelRes.stdout).toContain("已取消清理。");
    expect(await fs.pathExists(filePath)).toBe(true);

    // media prune --keep-recent 0 (default non-negative) still works in --dry-run.
    const keepZeroRes = await runCli(entry, ["media", "prune", "--project", projectRoot, "--dry-run", "--keep-recent", "0"]);
    expect(keepZeroRes.stdout).toContain("废片清理预览");

    // research ingest --comment-limit 0 must fail cleanly with CliUserError (no stack trace).
    const badLimit = await runCliWithClosedStdin(entry, [
      "research", "ingest", "--project", projectRoot, "--source", "https://example.com", "--comment-limit", "0", "--dry-run"
    ]);
    expect(badLimit.code).not.toBe(0);
    expect(badLimit.stderr).toContain("positive integer");
    expect(badLimit.stderr).not.toMatch(/^\s+at /m);
  });

  test("libtv login web honors --timeout & --non-interactive, and libtv node only reads stdin with --stdin", { timeout: 30000 }, async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const entry = await buildCliToTemp(cliRoot);

    // 1. libtv login web --non-interactive rejects immediately without waiting
    const niRes = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [entry, "--non-interactive", "libtv", "login", "web", "--timeout", "10"], {
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(niRes.code).not.toBe(0);
    expect(niRes.stderr).toContain("非交互模式");

    // 2. libtv login web --timeout 1 exits cleanly on timeout
    const timeoutStart = Date.now();
    const timeoutRes = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [entry, "libtv", "login", "web", "--timeout", "1"], {
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(timeoutRes.code).not.toBe(0);
    expect(timeoutRes.stderr).toContain("超时");
    expect(Date.now() - timeoutStart).toBeLessThan(10_000);

    // 3. libtv node without --stdin does NOT hang even when stdin pipe stays open
    const openPipeRes = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [entry, "libtv", "--mock", "node", "不存在的节点", "-p", "mock-project"],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      // Intentionally do NOT close child.stdin!
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    expect(openPipeRes.code).not.toBe(0);
    expect(openPipeRes.stderr).toContain("未找到节点");
  });

});
