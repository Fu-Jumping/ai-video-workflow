import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "tsup";
import { afterEach, describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);
// 本文件用例都要先跑 esbuild 构建、再串行启动多个 dist CLI 子进程，满载并行下单个用例实测可达 10 秒量级（Q48 偶发超时）；
// 显式超时预算统一放宽到 60 秒（满载最坏估值的 3 倍以上，参照 Q45 先例），只放宽预算、不改断言语义。
const CLI_TEST_TIMEOUT_MS = 60000;
const tempRoots: string[] = [];
const stepDirs = ["01_概念策划", "02_世界设定", "03_分镜与镜头", "04_关键帧生成", "05_视频生成", "06_执行计划"];

async function run(command: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync(command, args, {
    cwd
  });
}

async function runExpectFailure(command: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  try {
    await run(command, args, cwd);
  } catch (error) {
    const failed = error as { code?: number | null; stdout?: string; stderr?: string };
    expect(failed.code).not.toBe(0);
    return {
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? ""
    };
  }
  throw new Error("Expected command to fail");
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function buildCli(cliRoot: string): Promise<void> {
  const outDir = path.join(cliRoot, "dist-cli-test");
  await fs.remove(outDir);
  tempRoots.push(outDir);
  const prevCwd = process.cwd();
  process.chdir(cliRoot);
  try {
    await build({
      entry: ["src/index.ts"],
      format: ["esm"],
      dts: false,
      clean: true,
      outDir,
      silent: true,
      target: "es2022",
      tsconfig: "tsconfig.build.json"
    });
  } finally {
    process.chdir(prevCwd);
  }
}

async function seedWorkflowProject(projectRoot: string, ide = "codex"): Promise<void> {
  await fs.ensureDir(projectRoot);
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "formatVersion: 1",
      'minAppVersion: "0.1.0"',
      "pack: official-ai-video",
      `ide: ${ide}`,
      "platforms:",
      "  image:",
      "    default: openai",
      "  video:",
      "    default: runway",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true",
      "content:",
      "  format_version: 1"
    ].join("\n"),
    "utf8"
  );
  for (const stepDir of stepDirs) {
    await fs.ensureDir(path.join(projectRoot, stepDir));
  }
}

async function seedOfficialExampleProject(prefix: string): Promise<string> {
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(tempRoot);
  const projectRoot = path.join(tempRoot, "官方示例-云上早市");
  await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
  await fs.remove(path.join(projectRoot, "_views"));
  return projectRoot;
}

async function exportInProjectView(cliRoot: string, projectRoot: string): Promise<void> {
  const repoRoot = path.resolve(cliRoot, "..", "..");
  await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "export-obsidian", "--project", projectRoot, "--in-project-view"], repoRoot);
}

describe("built CLI", () => {
  test("sync resolves the official pack from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-sync-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot);

    await buildCli(cliRoot);
    await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "sync", "--project", projectRoot, "--ide", "codex"], cliRoot);

    await expect(fs.pathExists(path.join(projectRoot, ".codex", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".codex", "skills", "film-workflow", "SKILL.md"))).resolves.toBe(true);
  });

  test("sync writes Cursor rules, skills, and runtime mirror from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-cursor-sync-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "cursor");

    await buildCli(cliRoot);
    await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "sync", "--project", projectRoot, "--ide", "cursor"], cliRoot);

    await expect(fs.pathExists(path.join(projectRoot, ".cursor", "skills", "film-workflow", "SKILL.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".cursor", "rules", "ai-video-workflow.mdc"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".cursor", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).resolves.toBe(true);
  });

  test("sync writes Claude Code skills, command entry, and runtime mirror from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-claude-sync-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "claude-code");

    await buildCli(cliRoot);
    await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "sync", "--project", projectRoot, "--ide", "claude-code"], cliRoot);

    await expect(fs.pathExists(path.join(projectRoot, "CLAUDE.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".claude", "skills", "film-workflow", "SKILL.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".claude", "commands", "ai-video-workflow.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".claude", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).resolves.toBe(true);
  });

  test("sync writes Trae skills, rules, specs, and documents from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-trae-sync-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "trae");

    await buildCli(cliRoot);
    await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "sync", "--project", projectRoot, "--ide", "trae"], cliRoot);

    await expect(fs.pathExists(path.join(projectRoot, "AGENTS.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "CLAUDE.md"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, ".trae", "skills", "film-workflow", "SKILL.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".trae", "rules", "ai-video-workflow.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".trae", "specs", "ai-video-workflow", "indexes", "capability-index.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".trae", "documents", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).resolves.toBe(true);
  });

  test("init accepts explicit options for scripted project creation", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-init-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "init",
        "--name",
        "scripted-demo",
        "--ide",
        "codex",
        "--image",
        "openai",
        "--video",
        "runway"
      ],
      targetRoot
    );

    const projectRoot = path.join(targetRoot, "scripted-demo");
    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".codex", "skills", "film-workflow", "SKILL.md"))).resolves.toBe(true);

    const config = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    expect(config).toContain("ide: codex");
    expect(config).toContain("default: openai");
    expect(config).toContain("default: runway");
    expect(config).toContain("research_step:");
    expect(config).toContain("enabled: true");
    expect(result.stdout).toContain(`已创建项目：scripted-demo（目标目录：${projectRoot}）`);
    expect(result.stdout).toContain("项目路径：");
    expect(result.stdout).toContain("请在智能体中打开这个目录");
    expect(result.stdout).toContain("00_前期研究/00_研究总览.md");
    expect(result.stdout).toContain("verify --project");
  }, CLI_TEST_TIMEOUT_MS);

  test("init refuses a nested project before entering any interactive prompt", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-init-nested-"));
    tempRoots.push(targetRoot);
    const existing = path.join(targetRoot, "existing");
    await fs.ensureDir(existing);
    await fs.writeFile(
      path.join(existing, "project.config.yaml"),
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: runway\n",
      "utf8"
    );

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "init", "--name", "sub-proj"],
      existing
    );
    expect(result.stderr).toContain("Refusing to create a nested project");
    expect(result.stderr).not.toContain("Choose the default image platform");
    expect(result.stderr).not.toContain("Project directory name");
    expect(result.stderr).not.toMatch(/^\s+at /m);
    await expect(fs.pathExists(path.join(existing, "sub-proj"))).resolves.toBe(false);
  }, CLI_TEST_TIMEOUT_MS);

  test("init converts a closed interactive prompt into a single readable error", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-init-cancel-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "init", "--name", "cancel-demo"],
      targetRoot
    );
    expect(result.stderr).toContain("Interactive prompt was cancelled");
    expect(result.stderr).not.toContain("User force closed");
    expect(result.stderr).not.toContain("unsettled top-level await");
    expect(result.stderr).not.toContain("node:internal");
    expect(result.stderr).not.toMatch(/^\s+at /m);
  }, CLI_TEST_TIMEOUT_MS);

  test("init accepts --pack and seeds templates from the custom pack with official fallback", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-init-pack-"));
    tempRoots.push(targetRoot);
    const customPackRoot = path.join(repoRoot, "packs", "r3-test-pack");
    tempRoots.push(customPackRoot);
    await fs.ensureDir(path.join(customPackRoot, "templates", "06_执行计划"));
    await fs.writeFile(path.join(customPackRoot, "pack.yaml"), "name: r3-test-pack\nversion: 0.1.0\ndisplayName: R3 Test\n", "utf8");
    await fs.writeFile(path.join(customPackRoot, "templates", "06_执行计划", "00_执行计划.md"), "# custom-pack-marker\n", "utf8");

    await buildCli(cliRoot);
    const result = await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "init",
        "--name",
        "custom-pack-demo",
        "--ide",
        "codex",
        "--image",
        "openai",
        "--video",
        "runway",
        "--start-from",
        "script",
        "--pack",
        "r3-test-pack"
      ],
      targetRoot
    );

    const projectRoot = path.join(targetRoot, "custom-pack-demo");
    const config = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    expect(config).toContain("pack: r3-test-pack");
    await expect(fs.readFile(path.join(projectRoot, "06_执行计划", "00_执行计划.md"), "utf8")).resolves.toContain("custom-pack-marker");
    // Official fallback for templates the custom pack does not provide
    await expect(fs.pathExists(path.join(projectRoot, "01_概念策划", "故事内核.md"))).resolves.toBe(true);
  }, 20000);

  test("init --pack rejects an unknown pack with a readable error", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-init-badpack-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "init",
        "--name",
        "bad-pack-demo",
        "--ide",
        "codex",
        "--image",
        "openai",
        "--video",
        "runway",
        "--start-from",
        "script",
        "--pack",
        "no-such-pack"
      ],
      targetRoot
    );

    expect(result.stdout + result.stderr).toContain("Pack not found: no-such-pack");
    await expect(fs.pathExists(path.join(targetRoot, "bad-pack-demo"))).resolves.toBe(false);
  }, 20000);

  test("init supports script mode for complete-script projects", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-init-script-mode-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "init",
        "--name",
        "script-demo",
        "--ide",
        "codex",
        "--image",
        "openai",
        "--video",
        "runway",
        "--start-from",
        "script"
      ],
      targetRoot
    );

    const projectRoot = path.join(targetRoot, "script-demo");
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "01_概念策划", "故事内核.md"))).resolves.toBe(true);

    const config = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    expect(config).toContain("enabled: false");
    expect(result.stdout).toContain("01_概念策划/故事内核.md");
    expect(result.stdout).not.toContain("00_前期研究/00_研究总览.md");
  });

  test("invalid CLI choices use readable errors without default stack traces", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-invalid-choice-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "init", "--name", "demo", "--ide", "codx", "--image", "openai", "--video", "runway"],
      targetRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Invalid AI IDE: codx");
    expect(output).toContain("Expected one of: codex, cursor, claude-code, trae");
    expect(output).toContain("Did you mean codex?");
    expect(output).not.toContain("TypeError");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
  });

  test("verify validates IDE choices before project verification", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-invalid-verify-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "verify", "--project", targetRoot, "--ide", "codx"],
      targetRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Invalid AI IDE: codx");
    expect(output).toContain("Did you mean codex?");
    expect(output).not.toContain("TypeError");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
  });

  test("sync validates IDE choices with readable errors and does not write files", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-sync-invalid-ide-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "sync", "--project", targetRoot, "--ide", "codx"],
      targetRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Invalid AI IDE: codx");
    expect(output).toContain("Did you mean codex?");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
    expect(await fs.readdir(targetRoot)).toEqual([]);
  });

  test("doctor validates IDE choices with readable errors", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-doctor-invalid-ide-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "doctor", "--project", targetRoot, "--ide", "codx"],
      targetRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Invalid AI IDE: codx");
    expect(output).toContain("Did you mean codex?");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
    expect(await fs.readdir(targetRoot)).toEqual([]);
  });

  test("impact rejects file project roots without writing files or printing stack traces", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-impact-file-root-"));
    tempRoots.push(targetRoot);
    const projectPath = path.join(targetRoot, "project.md");
    await fs.writeFile(projectPath, "# Not a project\n", "utf8");

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "impact", "--project", projectPath, "关键词"],
      targetRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Project root must be a directory");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
    await expect(fs.readFile(projectPath, "utf8")).resolves.toBe("# Not a project\n");
    expect(await fs.readdir(targetRoot)).toContain("project.md");
  });

  test("deviation add rejects file project roots without writing files or printing stack traces", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-deviation-file-root-"));
    tempRoots.push(targetRoot);
    const projectPath = path.join(targetRoot, "project.md");
    await fs.writeFile(projectPath, "# Not a project\n", "utf8");

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "deviation", "add", "--project", projectPath, "--rule", "missing-step6-file"],
      targetRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Project root must be a directory");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
    await expect(fs.pathExists(path.join(targetRoot, "deviations.yaml"))).resolves.toBe(false);
    await expect(fs.readFile(projectPath, "utf8")).resolves.toBe("# Not a project\n");
  });

  test("verify --step 7 is accepted by the built CLI", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-step7-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "init",
        "--name",
        "step7-demo",
        "--ide",
        "codex",
        "--image",
        "openai",
        "--video",
        "runway",
        "--start-from",
        "script"
      ],
      targetRoot
    );
    const projectRoot = path.join(targetRoot, "step7-demo");
    const result = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "verify", "--project", projectRoot, "--ide", "codex", "--step", "7"],
      targetRoot
    );

    expect(result.stdout).toContain("Verification passed");
    expect(result.stderr).not.toContain("Hint:");
  });

  test("verify failure prints a hint pointing at doctor and deviation add", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const targetRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-verify-hint-"));
    tempRoots.push(targetRoot);

    await buildCli(cliRoot);
    await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "init",
        "--name",
        "hint-demo",
        "--ide",
        "codex",
        "--image",
        "openai",
        "--video",
        "runway",
        "--start-from",
        "script"
      ],
      targetRoot
    );
    const projectRoot = path.join(targetRoot, "hint-demo");
    await fs.writeFile(path.join(projectRoot, "07_发布物料", "00_发布总表.md"), "# 测试注入\n", "utf8");

    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "verify", "--project", projectRoot, "--ide", "codex", "--step", "7"],
      targetRoot
    );
    expect(result.stderr).toContain("Hint:");
    expect(result.stderr).toContain("doctor");
    expect(result.stderr).toContain("deviation add");
  });

  test("export-obsidian creates a vault projection from the official example", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-"));
    tempRoots.push(outRoot);

    await buildCli(cliRoot);
    await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "export-obsidian",
        "--project",
        path.join(repoRoot, "examples", "官方示例-云上早市"),
        "--out",
        outRoot,
        "--force"
      ],
      repoRoot
    );

    await expect(fs.pathExists(path.join(outRoot, "00_开始审阅", "00_项目首页.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(outRoot, "03_审阅工具", "全局画布", "流程图.canvas"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(outRoot, "03_审阅工具", "数据看板", "镜头.base"))).resolves.toBe(true);
  });

  test("export-obsidian and verify-obsidian support in-project view targets", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-in-project-"));
    tempRoots.push(tempRoot);
    const projectRoot = path.join(tempRoot, "官方示例-云上早市");
    const otherVaultRoot = path.join(tempRoot, "external-vault");
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);

    await buildCli(cliRoot);
    const exportResult = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "export-obsidian", "--project", projectRoot, "--in-project-view"],
      repoRoot
    );
    const verifyResult = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "verify-obsidian", "--project", projectRoot, "--in-project-view"],
      repoRoot
    );

    expect(exportResult.stdout).toContain("_views");
    expect(exportResult.stdout).toContain("obsidian");
    expect(verifyResult.stdout).toContain("Obsidian projection verification passed");
    await expect(fs.pathExists(path.join(projectRoot, "_views", "obsidian", "00_开始审阅", "00_项目首页.md"))).resolves.toBe(true);

    const conflictingTarget = await runExpectFailure(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "export-obsidian",
        "--project",
        projectRoot,
        "--out",
        otherVaultRoot,
        "--in-project-view"
      ],
      repoRoot
    );
    expect(`${conflictingTarget.stdout}\n${conflictingTarget.stderr}`).toContain("Use either --out or --in-project-view");

    const missingVaultTarget = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "verify-obsidian", "--project", projectRoot],
      repoRoot
    );
    expect(`${missingVaultTarget.stdout}\n${missingVaultTarget.stderr}`).toContain("Missing --vault");
  }, CLI_TEST_TIMEOUT_MS);

  test("clean-view dry-run reports in-project view cleanup without deleting files", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-clean-view-"));
    tempRoots.push(tempRoot);
    const projectRoot = path.join(tempRoot, "官方示例-云上早市");
    const homePath = path.join(projectRoot, "_views", "obsidian", "00_开始审阅", "00_项目首页.md");
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
    await fs.remove(path.join(projectRoot, "_views"));

    await buildCli(cliRoot);
    await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "export-obsidian", "--project", projectRoot, "--in-project-view"], repoRoot);
    const { stdout } = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "clean-view", "--project", projectRoot, "--dry-run"],
      repoRoot
    );

    expect(stdout).toContain("Obsidian view clean dry-run");
    expect(stdout).toContain("would remove generated files");
    expect(stdout).toContain("no files were deleted");
    await expect(fs.pathExists(homePath)).resolves.toBe(true);
  }, CLI_TEST_TIMEOUT_MS);

  test("clean-view dry-run supports step filters without deleting files", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const projectRoot = await seedOfficialExampleProject("ai-video-workflow-cli-clean-view-step-");
    const stepFourProjection = path.join(projectRoot, "_views", "obsidian", "01_阶段审核", "04_关键帧生成", "图片发片提示词总单.md");

    await buildCli(cliRoot);
    await exportInProjectView(cliRoot, projectRoot);
    const { stdout } = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "clean-view", "--project", projectRoot, "--step", "4", "--dry-run"],
      repoRoot
    );

    expect(stdout).toContain("Obsidian view clean dry-run");
    expect(stdout).toContain("- filters:");
    expect(stdout).toContain("  - step: 4");
    expect(stdout).toContain("would remove generated files");
    expect(stdout).toContain("cleanup risk: low");
    expect(stdout).toContain("matched generated files by type:");
    expect(stdout).toContain("workflow-notes: 2");
    expect(stdout).toContain("01_阶段审核/04_关键帧生成/00_阶段审核.md");
    expect(stdout).toContain("01_阶段审核/04_关键帧生成/图片发片提示词总单.md");
    expect(stdout).toContain("next command:");
    expect(stdout).toContain("--step 4");
    await expect(fs.pathExists(stepFourProjection)).resolves.toBe(true);
  }, CLI_TEST_TIMEOUT_MS);

  test("rebuild-view refreshes the in-project view and preserves user notes", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-rebuild-view-"));
    tempRoots.push(tempRoot);
    const projectRoot = path.join(tempRoot, "官方示例-云上早市");
    const vaultRoot = path.join(projectRoot, "_views", "obsidian");
    const storyProjection = path.join(vaultRoot, "01_阶段审核", "01_概念策划", "故事内核.md");
    const userNote = path.join(vaultRoot, "04_个人笔记", "manual-review.md");
    await fs.copy(path.join(repoRoot, "examples", "官方示例-云上早市"), projectRoot);
    await fs.remove(path.join(projectRoot, "_views"));

    await buildCli(cliRoot);
    await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "export-obsidian", "--project", projectRoot, "--in-project-view"], repoRoot);
    await fs.writeFile(userNote, "# 手写审阅\n\n保留这条笔记。\n", "utf8");
    await fs.appendFile(path.join(projectRoot, "01_概念策划", "故事内核.md"), "\nCLI 重建后应该进入观看层。\n", "utf8");
    const { stdout } = await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "rebuild-view", "--project", projectRoot], repoRoot);

    expect(stdout).toContain("Obsidian view rebuild:");
    expect(stdout).toContain("sync: ran");
    expect(stdout).toContain("verification: passed");
    await expect(fs.readFile(storyProjection, "utf8")).resolves.toContain("CLI 重建后应该进入观看层");
    await expect(fs.readFile(userNote, "utf8")).resolves.toContain("保留这条笔记");
  }, CLI_TEST_TIMEOUT_MS);

  test("rebuild-view supports shot filters and preserves user notes", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const projectRoot = await seedOfficialExampleProject("ai-video-workflow-cli-rebuild-view-shot-");
    const vaultRoot = path.join(projectRoot, "_views", "obsidian");
    const shotTwoProjection = path.join(
      vaultRoot,
      "01_阶段审核",
      "03_分镜与镜头",
      "场-001_云上早市",
      "镜头组-001_清晨邀约",
      "镜头-002_云上早市的黑伞",
      "00_镜头-002_云上早市的黑伞.md"
    );
    const shotOneProjection = path.join(
      vaultRoot,
      "01_阶段审核",
      "03_分镜与镜头",
      "场-001_云上早市",
      "镜头组-001_清晨邀约",
      "镜头-001_清晨前的邀请",
      "00_镜头-001_清晨前的邀请.md"
    );
    const userNote = path.join(vaultRoot, "04_个人笔记", "manual-review.md");

    await buildCli(cliRoot);
    await exportInProjectView(cliRoot, projectRoot);
    const shotOneBefore = await fs.readFile(shotOneProjection, "utf8");
    await fs.writeFile(userNote, "# 手写审阅\n\n局部重建也应该保留。\n", "utf8");
    await fs.appendFile(
      path.join(
        projectRoot,
        "03_分镜与镜头",
        "场-001_云上早市",
        "镜头组-001_清晨邀约",
        "镜头-002_云上早市的黑伞",
        "00_镜头-002_云上早市的黑伞.md"
      ),
      "\nCLI 局部重建后应该进入镜头 002。\n",
      "utf8"
    );
    const { stdout } = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "rebuild-view", "--project", projectRoot, "--shot", "2"],
      repoRoot
    );

    expect(stdout).toContain("Obsidian view rebuild:");
    expect(stdout).toContain("  - shot: shot-002");
    expect(stdout).toContain("verification: passed");
    await expect(fs.readFile(shotTwoProjection, "utf8")).resolves.toContain("CLI 局部重建后应该进入镜头 002");
    await expect(fs.readFile(shotOneProjection, "utf8")).resolves.toBe(shotOneBefore);
    await expect(fs.readFile(userNote, "utf8")).resolves.toContain("局部重建也应该保留");
  }, CLI_TEST_TIMEOUT_MS);

  test("clean-view rejects invalid filters without default stack traces", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await seedOfficialExampleProject("ai-video-workflow-cli-clean-view-invalid-filter-");

    await buildCli(cliRoot);
    await exportInProjectView(cliRoot, projectRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "clean-view", "--project", projectRoot, "--kind", "unknown"],
      path.resolve(cliRoot, "..", "..")
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Invalid clean-view kind: unknown");
    expect(output).toContain("Expected one of: workflow-notes, shot-pages, canvas, base, dashboard, obsidian-ui");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
  }, CLI_TEST_TIMEOUT_MS);

  test("export-obsidian rejects missing projects without creating a vault or printing stack traces", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-missing-project-"));
    tempRoots.push(tempRoot);
    const missingProject = path.join(tempRoot, "missing-project");
    const outRoot = path.join(tempRoot, "vault");

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "export-obsidian", "--project", missingProject, "--out", outRoot],
      repoRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Project root does not exist");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
    await expect(fs.pathExists(outRoot)).resolves.toBe(false);
  });

  test("verify-obsidian rejects file vault targets with readable errors", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-file-vault-"));
    tempRoots.push(tempRoot);
    const vaultPath = path.join(tempRoot, "vault.md");
    await fs.writeFile(vaultPath, "# Not a vault\n", "utf8");

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "verify-obsidian",
        "--project",
        path.join(repoRoot, "examples", "官方示例-云上早市"),
        "--vault",
        vaultPath
      ],
      repoRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("obsidian-vault-not-directory");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
  });

  test("mcp-context rejects file project roots without printing stack traces", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-mcp-file-root-"));
    tempRoots.push(tempRoot);
    const projectPath = path.join(tempRoot, "project.md");
    await fs.writeFile(projectPath, "# Not a project\n", "utf8");

    await buildCli(cliRoot);
    const result = await runExpectFailure(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "mcp-context", "--project", projectPath],
      cliRoot
    );
    const output = `${result.stdout}\n${result.stderr}`;

    expect(output).toContain("Project root must be a directory");
    expect(output).not.toContain("node:internal");
    expect(output).not.toContain("at Command");
  });

  test("export-obsidian dry-run reports operations without writing files", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-dry-run-"));
    tempRoots.push(parentRoot);
    const outRoot = path.join(parentRoot, "vault");

    await buildCli(cliRoot);
    const { stdout } = await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "export-obsidian",
        "--project",
        path.join(repoRoot, "examples", "官方示例-云上早市"),
        "--out",
        outRoot,
        "--dry-run"
      ],
      repoRoot
    );

    expect(stdout).toContain("Obsidian export operations:");
    expect(stdout).toContain("Dry run complete");
    await expect(fs.pathExists(path.join(outRoot, "00_开始审阅", "00_项目首页.md"))).resolves.toBe(false);
  });

  test("export-obsidian can include optional Obsidian UI suggestions", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-ui-"));
    tempRoots.push(outRoot);

    await buildCli(cliRoot);
    await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "export-obsidian",
        "--project",
        path.join(repoRoot, "examples", "官方示例-云上早市"),
        "--out",
        outRoot,
        "--include-obsidian-ui"
      ],
      repoRoot
    );

    await expect(fs.pathExists(path.join(outRoot, ".obsidian", "bookmarks.json"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(outRoot, ".obsidian", "ai-video-workflow-suggested", "workspace.json"))).resolves.toBe(true);
  });

  test("export-obsidian dry-run with UI suggestions reports existing config without writing files", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-obsidian-ui-existing-"));
    tempRoots.push(outRoot);
    const bookmarksPath = path.join(outRoot, ".obsidian", "bookmarks.json");
    await fs.ensureDir(path.dirname(bookmarksPath));
    await fs.writeFile(bookmarksPath, "{\"items\":[{\"title\":\"User Bookmark\"}]}\n", "utf8");

    await buildCli(cliRoot);
    const { stdout } = await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "export-obsidian",
        "--project",
        path.join(repoRoot, "examples", "官方示例-云上早市"),
        "--out",
        outRoot,
        "--dry-run",
        "--include-obsidian-ui"
      ],
      repoRoot
    );

    expect(stdout).toContain("skipped-user-config-existing");
    await expect(fs.pathExists(path.join(outRoot, ".obsidian", "ai-video-workflow-suggested", "bookmarks.json"))).resolves.toBe(false);
    await expect(fs.readFile(bookmarksPath, "utf8")).resolves.toContain("User Bookmark");
  });

  test("mcp-context prints read-only project context from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(cliRoot, "..", "..");

    await buildCli(cliRoot);
    const { stdout } = await run(
      process.execPath,
      [
        path.join(cliRoot, "dist-cli-test", "index.js"),
        "mcp-context",
        "--project",
        path.join(repoRoot, "examples", "官方示例-云上早市")
      ],
      repoRoot
    );

    expect(stdout).toContain("\"shots\"");
    expect(stdout).toContain("\"verificationCommands\"");
    expect(stdout).toContain("\"contentRoot\": \"03_分镜与镜头\"");
    expect(stdout).toContain("04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01");
    expect(stdout).toContain("05_视频生成/00_视频发片提示词总单.md#shot-001");
    expect(stdout).not.toMatch(/[A-Z]:\\\\|[A-Z]:\\\/|file:\/\/|vscode:\/\//);
  });

  test("impact prints direct matches from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-impact-"));
    tempRoots.push(projectRoot);
    await fs.ensureDir(path.join(projectRoot, "01_概念策划"));
    await fs.writeFile(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\n测试关键词。\n", "utf8");

    await buildCli(cliRoot);
    const { stdout } = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "impact", "测试关键词", "--project", projectRoot],
      cliRoot
    );

    expect(stdout).toContain('Impact analysis for "测试关键词"');
    expect(stdout).toContain("01_概念策划/故事内核.md");
  });

  test("help exposes the read-only MCP server command from the bundled ESM entry", async () => {
    const cliRoot = path.resolve(__dirname, "..");

    await buildCli(cliRoot);
    const { stdout } = await run(process.execPath, [path.join(cliRoot, "dist-cli-test", "index.js"), "--help"], cliRoot);

    expect(stdout).toContain("mcp-context");
    expect(stdout).toContain("mcp-server");
    expect(stdout).toContain("research");
    expect(stdout).toContain("clean-view");
    expect(stdout).toContain("rebuild-view");
    expect(stdout).toContain("impact");
  });

  test("I-08 回归：sync 跳过用户自定义宿主文件时输出清晰保留提示", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-cli-sync-custom-host-"));
    tempRoots.push(projectRoot);
    await seedWorkflowProject(projectRoot, "codex");
    await fs.writeFile(path.join(projectRoot, "GEMINI.md"), "# 我的自定义 Gemini 规则\n", "utf8");

    await buildCli(cliRoot);
    const { stdout } = await run(
      process.execPath,
      [path.join(cliRoot, "dist-cli-test", "index.js"), "sync", "--project", projectRoot, "--ide", "codex"],
      cliRoot
    );

    expect(stdout).toContain("已保留用户自定义宿主文件（未覆盖）：GEMINI.md");
    expect(stdout).toContain("Sync complete");
    await expect(fs.readFile(path.join(projectRoot, "GEMINI.md"), "utf8")).resolves.toBe("# 我的自定义 Gemini 规则\n");
  }, CLI_TEST_TIMEOUT_MS);

  test("P2-6 回归：bin/ai-video-workflow.mjs --help 正常退出 0（兼容 --preserve-symlinks-main），缺失 dist 时退出码为 1", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const realBinPath = path.join(cliRoot, "bin", "ai-video-workflow.mjs");
    const distEntryPath = path.join(cliRoot, "dist", "index.js");

    // 1. 缺失 dist/index.js 时必须以退出码 1 报错退出
    const missingDistRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-bin-missing-dist-"));
    tempRoots.push(missingDistRoot);
    const isolatedBin = path.join(missingDistRoot, "bin", "ai-video-workflow.mjs");
    await fs.ensureDir(path.dirname(isolatedBin));
    await fs.copyFile(realBinPath, isolatedBin);

    let missingExitCode: number | null | undefined;
    let missingStderr = "";
    try {
      await run(process.execPath, [isolatedBin, "--help"], missingDistRoot);
      throw new Error("Expected bin script to exit 1 when dist/index.js is missing");
    } catch (error) {
      const failed = error as { code?: number | null; stderr?: string };
      missingExitCode = failed.code;
      missingStderr = failed.stderr ?? "";
    }
    expect(missingExitCode).toBe(1);
    expect(missingStderr).toContain("missing apps/cli/dist/index.js");

    // 2. dist/index.js 存在时，bin/ai-video-workflow.mjs --help 正常退出 0
    let targetBinToTest = realBinPath;
    if (!(await fs.pathExists(distEntryPath))) {
      await buildCli(cliRoot);
      const smokePkgRoot = path.join(cliRoot, ".tmp-bin-smoke");
      tempRoots.push(smokePkgRoot);
      await fs.ensureDir(path.join(smokePkgRoot, "bin"));
      await fs.ensureDir(path.join(smokePkgRoot, "dist"));
      await fs.copyFile(realBinPath, path.join(smokePkgRoot, "bin", "ai-video-workflow.mjs"));
      await fs.copy(path.join(cliRoot, "dist-cli-test"), path.join(smokePkgRoot, "dist"));
      targetBinToTest = path.join(smokePkgRoot, "bin", "ai-video-workflow.mjs");
    }

    const helpRes = await run(process.execPath, [targetBinToTest, "--help"], cliRoot);
    expect(helpRes.stdout).toContain("ai-video-workflow");
    expect(helpRes.stdout).toContain("verify");

    // 3. 当环境支持文件软链时，额外验证 --preserve-symlinks-main 经 realpathSync 正常解析
    const symlinkDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-bin-symlink-"));
    tempRoots.push(symlinkDir);
    const symlinkBin = path.join(symlinkDir, "ai-video-workflow-link.mjs");
    let symlinkCreated = false;
    try {
      await fs.symlink(targetBinToTest, symlinkBin, "file");
      symlinkCreated = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
    }
    if (symlinkCreated) {
      const symlinkHelp = await run(process.execPath, ["--preserve-symlinks-main", symlinkBin, "--help"], symlinkDir);
      expect(symlinkHelp.stdout).toContain("ai-video-workflow");
    }
  }, CLI_TEST_TIMEOUT_MS);
});
