import fs from "fs-extra";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CORE_AGENT_SKILL_NAMES } from "../src/lib/agent-workspace.js";
import { STEP5_PROMPT_SHEET_REL_PATH } from "../src/lib/constants.js";
import { deviationScopeMatches } from "../src/lib/deviations.js";
import { checkProjectFreshness } from "../src/lib/doctor.js";
import { analyzeImpact } from "../src/lib/impact.js";
import { createProject } from "../src/lib/init.js";
import { cleanInProjectObsidianView, parseCleanViewFilter } from "../src/lib/maintenance.js";
import { legacyKeyframeNumber } from "../src/lib/migration-preview.js";
import { validateSafeDirectoryName } from "../src/lib/name-validation.js";
import { hashContent, projectionManifestPath, renderProjectionManifest } from "../src/lib/obsidian/manifest.js";
import { readProjectConfig, setLibtvTargetOverride } from "../src/lib/project-config.js";
import { withProjectFileLock } from "../src/lib/project-file-lock.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import { inspectProjectIdeSyncStatus, syncProject } from "../src/lib/sync.js";
import { normalizeSafeExternalHttpUrl } from "../src/lib/url-safety.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const dirSymlinkType = process.platform === "win32" ? "junction" : "dir";

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createMinimalProject(
  prefix: string,
  options?: { projectName?: string; withSync?: boolean }
): Promise<{ base: string; projectRoot: string }> {
  const base = await makeTempDir(prefix);
  const projectRoot = await createProject({
    targetRoot: base,
    projectName: options?.projectName ?? "audit-f1b-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  if (options?.withSync) {
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  }
  return { base, projectRoot };
}

describe("F1b CLI Verify, Sync & Locks Overnight Audit Regressions", () => {
  test("D12b_cli_verify_sync_core-01: deviationScopeMatches supports D64 anchored paths", () => {
    const sheet = "05_视频生成/00_视频发片提示词总单.md";
    expect(deviationScopeMatches(`${sheet}#shot-001`, `${sheet}#shot-001`)).toBe(true);
    expect(deviationScopeMatches(`${sheet}#shot-001`, `${sheet}#shot-002`)).toBe(false);
    expect(deviationScopeMatches(`${sheet}#shot-001`, sheet)).toBe(false);
    expect(deviationScopeMatches(sheet, `${sheet}#shot-001`)).toBe(true);
    expect(deviationScopeMatches("05_视频生成", `${sheet}#shot-001`)).toBe(true);
    expect(deviationScopeMatches("#shot-001", `${sheet}#shot-001`)).toBe(false);
    expect(deviationScopeMatches(sheet, "#shot-001")).toBe(false);
  });

  test("D12b_cli_verify_sync_core-02: cleanInProjectObsidianView rejects symlinked _views parent directory", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-02-");
    const outsideDir = await makeTempDir("avw-f1b-02-ext-");
    const outsideObsidian = path.join(outsideDir, "obsidian");
    await fs.ensureDir(outsideObsidian);
    const trackedFile = path.join(outsideObsidian, "00_总览.md");
    await fs.writeFile(trackedFile, "# external\n", "utf8");
    await fs.writeFile(
      path.join(outsideObsidian, projectionManifestPath),
      renderProjectionManifest({
        schemaVersion: 2,
        generator: "cranefilm",
        generatedAt: "2026-01-01T00:00:00.000Z",
        projectName: "audit-f1b-project",
        projectRoot,
        viewMode: "in-project-view",
        files: [{ vaultPath: "00_总览.md", contentHash: "abc" }]
      }),
      "utf8"
    );

    const viewsLink = path.join(projectRoot, "_views");
    await fs.symlink(outsideDir, viewsLink, dirSymlinkType);

    await expect(cleanInProjectObsidianView({ projectRoot, dryRun: false })).rejects.toThrow(/符号链接|symlink/i);
    expect(await fs.pathExists(trackedFile)).toBe(true);
  });

  test("D12b_cli_verify_sync_core-03: verify flags uppercase FILE://, VSCODE://, file:/, and angle-bracketed </abs> links", async () => {
    const cases = [
      "[a](FILE:///Users/example/secret.png)",
      "[b](VSCODE://file/etc/hosts)",
      "[c](file:/Users/example/secret.md)",
      "[d](</Users/example/secret.md>)"
    ];
    for (const [index, snippet] of cases.entries()) {
      const { projectRoot } = await createMinimalProject(`avw-f1b-03-${index}-`, { withSync: true });
      await fs.outputFile(
        path.join(projectRoot, "01_概念策划", "故事内核.md"),
        `# 故事内核\n\n${snippet}\n\n[ok](https://example.com/page)\n[proto](//example.com/a)\n`,
        "utf8"
      );
      const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
      expect(result.issues.some((item) => item.code === "absolute-path-link"), snippet).toBe(true);
    }

    const { projectRoot: safeRoot } = await createMinimalProject("avw-f1b-03-safe-", { withSync: true });
    await fs.outputFile(
      path.join(safeRoot, "01_概念策划", "故事内核.md"),
      "# 故事内核\n\n[ok](https://example.com/page)\n[proto](//example.com/a)\n",
      "utf8"
    );
    const safeResult = await verifyProject({ projectRoot: safeRoot, ide: "codex", pack: "official-ai-video" });
    expect(safeResult.issues.filter((item) => item.code === "absolute-path-link")).toEqual([]);
  });

  test("D12b_cli_verify_sync_core-04: Step 4 content-tree linter strips avoid suffix and skips stale overridden prompt", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-04-");
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "00_镜头-001.md"),
      "# 镜头 001：雨夜石桥\n\n- 观看顺序：1\n- 目标时长：12秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "分镜-01.md"),
      [
        "# 分镜-01：起势",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "一名侠客站在雨夜石桥上。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 01",
        "- 关键时刻：起势",
        "",
        "```text",
        "一名侠客站在雨夜石桥上，灯笼柔光。",
        "避免：不要出现现代车辆、不再有文字。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    const { config } = await readProjectConfig(projectRoot);
    const avoidResult = await lintProjectPrompts({ projectRoot, config, step: 4 });
    expect(
      [...avoidResult.issues, ...avoidResult.warnings].filter((item) => item.code === "prompt-negative-in-positive")
    ).toEqual([]);

    await fs.outputFile(
      path.join(groupDir, "镜头-001", "分镜-01.md"),
      [
        "# 分镜-01：起势",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "一名侠客站在雨夜石桥上。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 01",
        "- 关键时刻：起势",
        "",
        "```text",
        "不再有文字，没有任何灯笼。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.outputJson(path.join(projectRoot, ".cranefilm", "shot-overrides.json"), {
      version: 1,
      shots: {
        "shot-001": {
          keyframes: [
            {
              id: "keyframe-01",
              syncMode: "manual",
              manualPrompt: "一名侠客静立石桥中央，雨雾柔和。"
            }
          ]
        }
      }
    });

    const overrideResult = await lintProjectPrompts({ projectRoot, config, step: 4 });
    expect(
      [...overrideResult.issues, ...overrideResult.warnings].filter((item) => item.code === "prompt-negative-in-positive")
    ).toEqual([]);
  });

  test("D12b_cli_verify_sync_core-05: sensitive auth scan only exempts anchored Step 0 archive dirs", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-05-", { withSync: true });
    await fs.outputFile(path.join(projectRoot, "01_概念策划", "media", "notes.md"), "token: sk-secret-123\n", "utf8");
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "raw", "bio.json"),
      "{\"note\": \"token: sk-secret-json\"}\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "auth.json"),
      JSON.stringify({ access_token: "tok-val", cookie: "sid=1", api_key: "key-1" }),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "raw", "bio.md"),
      "token: sk-secret-456\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "raw", "dump.json"),
      "{\"token\": \"allowed-in-raw\"}\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "cookies", "c.json"),
      "{\"cookie\": \"allowed-in-cookies\"}\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "metadata.json"),
      JSON.stringify({ source_id: "SRC-0001", auth_material_excluded: true, privacy_policy: "no account material" }),
      "utf8"
    );

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    const authPaths = result.issues
      .filter((item) => item.code === "research-sensitive-auth-material")
      .map((item) => item.path);

    expect(authPaths).toContain("01_概念策划/media/notes.md");
    expect(authPaths).toContain("01_概念策划/auth.json");
    expect(authPaths).toContain("02_世界设定/角色/raw/bio.json");
    expect(authPaths).toContain("02_世界设定/角色/raw/bio.md");
    expect(authPaths).not.toContain("00_前期研究/_资料库/SRC-0001/raw/dump.json");
    expect(authPaths).not.toContain("00_前期研究/_资料库/SRC-0001/cookies/c.json");
    expect(authPaths).not.toContain("00_前期研究/_资料库/SRC-0001/metadata.json");
  });

  test("D12b_cli_verify_sync_core-06: relative markdown link check rejects symlinked targets escaping project root", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-06-", { withSync: true });
    const outsideDir = await makeTempDir("avw-f1b-06-ext-");
    await fs.outputFile(path.join(outsideDir, "secret.md"), "# outside\n", "utf8");
    await fs.symlink(path.join(outsideDir), path.join(projectRoot, "01_概念策划", "ext-dir"), dirSymlinkType);
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      "# 故事内核\n\n[ext](ext-dir/secret.md)\n",
      "utf8"
    );

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues.some((item) => item.code === "broken-relative-link")).toBe(true);
  });

  test("D12b_cli_verify_sync_core-07: url-safety blocks encoded forbidden params even alongside malformed percent escapes", () => {
    expect(() => normalizeSafeExternalHttpUrl("https://example.com/?t%6fken=secret123&bad=%E0%A4%A")).toThrow(
      /敏感|invalid-source-url/i
    );
    expect(() => normalizeSafeExternalHttpUrl("https://example.com/?t%6fken=bad%E0%A4%A")).toThrow(
      /敏感|invalid-source-url/i
    );
    expect(normalizeSafeExternalHttpUrl("https://example.com/?bad=%E0%A4%A&page=2")).toBe(
      "https://example.com/?bad=%E0%A4%A&page=2"
    );
  });

  test("D12b_cli_verify_sync_core-08: clean-view supports split shot IDs and does not over-match shot-001a when cleaning shot-001", async () => {
    expect(parseCleanViewFilter({ shots: ["shot-001a"] }).shots).toEqual(["shot-001a"]);

    const { projectRoot } = await createMinimalProject("avw-f1b-08-");
    const vaultRoot = path.join(projectRoot, "_views", "obsidian");
    await fs.ensureDir(path.join(vaultRoot, "02_镜头查表", "单镜头"));
    const shot1 = "02_镜头查表/单镜头/镜头-001.md";
    const shot1a = "02_镜头查表/单镜头/镜头-001a.md";
    const shot1b = "02_镜头查表/单镜头/镜头-001b.md";
    for (const rel of [shot1, shot1a, shot1b]) {
      await fs.outputFile(path.join(vaultRoot, rel), `# ${rel}\n`, "utf8");
    }
    await fs.writeFile(
      path.join(vaultRoot, projectionManifestPath),
      renderProjectionManifest({
        schemaVersion: 2,
        generator: "cranefilm",
        generatedAt: "2026-01-01T00:00:00.000Z",
        projectName: "audit-f1b-project",
        projectRoot,
        viewMode: "in-project-view",
        files: [shot1, shot1a, shot1b].map((vaultPath) => ({ vaultPath, contentHash: hashContent(`# ${vaultPath}\n`) }))
      }),
      "utf8"
    );

    await cleanInProjectObsidianView({
      projectRoot,
      dryRun: false,
      filter: parseCleanViewFilter({ shots: ["shot-001"] })
    });

    expect(await fs.pathExists(path.join(vaultRoot, shot1))).toBe(false);
    expect(await fs.pathExists(path.join(vaultRoot, shot1a))).toBe(true);
    expect(await fs.pathExists(path.join(vaultRoot, shot1b))).toBe(true);
  });

  test("D12b_cli_verify_sync_core-09: checkProjectFreshness rejects symlinked _views parent directory", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-09-");
    const outsideDir = await makeTempDir("avw-f1b-09-ext-");
    const outsideObsidian = path.join(outsideDir, "obsidian");
    await fs.ensureDir(outsideObsidian);
    await fs.writeFile(
      path.join(outsideObsidian, projectionManifestPath),
      renderProjectionManifest({
        schemaVersion: 2,
        generator: "cranefilm",
        generatedAt: "2026-01-01T00:00:00.000Z",
        projectName: "audit-f1b-project",
        projectRoot,
        viewMode: "in-project-view",
        files: []
      }),
      "utf8"
    );
    await fs.symlink(outsideDir, path.join(projectRoot, "_views"), dirSymlinkType);

    const report = await checkProjectFreshness(projectRoot);
    expect(
      report.staleItems.some(
        (item) => item.downstreamPath === `_views/obsidian/${projectionManifestPath}` && /符号链接|symlink/i.test(item.reason)
      )
    ).toBe(true);
  });

  test("D12b_cli_verify_sync_core-10: setLibtvTargetOverride rejects symlinked project.config.yaml", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-10-");
    const outsideDir = await makeTempDir("avw-f1b-10-ext-");
    const configPath = path.join(projectRoot, "project.config.yaml");
    const outsideConfig = path.join(outsideDir, "project.config.yaml");
    const original = await fs.readFile(configPath, "utf8");
    await fs.writeFile(outsideConfig, original, "utf8");
    await fs.remove(configPath);

    let symlinkCreated = false;
    try {
      await fs.symlink(outsideConfig, configPath, "file");
      symlinkCreated = true;
    } catch {
      // Skip only when OS denies unprivileged file symlink creation.
    }
    if (!symlinkCreated) {
      return;
    }

    await expect(
      setLibtvTargetOverride(projectRoot, "shot-001:video", { model: "seedance-2.0" })
    ).rejects.toThrow(/符号链接|symlink/i);
    expect((await fs.lstat(configPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(outsideConfig, "utf8")).toBe(original);
  });

  test("D12b_cli_verify_sync_core-11: Step 5 duration check detects fractional seconds exceeding max_shot_seconds", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-11-", { withSync: true });
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const cfg = await fs.readFile(cfgPath, "utf8");
    await fs.writeFile(
      cfgPath,
      cfg.replace(/video:\r?\n(\s+)default:\s*seedance/u, "video:\n$1default: seedance\n$1max_shot_seconds: 15"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ...STEP5_PROMPT_SHEET_REL_PATH.split("/")),
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "### 镜头 001",
        "",
        "#### 平台执行设置",
        "| 项目 | 值 |",
        "| --- | --- |",
        "| 默认视频平台 | seedance |",
        "| 目标时长 | 15.5秒 |",
        "| 画幅 | 16:9 |",
        "| 参考素材 | 无 |",
        "| 素材上传顺序 | 无 |",
        "| 负面约束 | 无 |",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 5 });
    expect(result.issues.some((item) => item.code === "shot-duration-exceeded")).toBe(true);
  });

  test("D12b_cli_verify_sync_core-12: verify accepts relative markdown links with balanced parentheses", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-12-", { withSync: true });
    await fs.outputFile(path.join(projectRoot, "01_概念策划", "notes_(v1).md"), "# notes\n", "utf8");
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      "# 故事内核\n\n[notes](notes_(v1).md)\n",
      "utf8"
    );

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(
      result.issues.filter((item) => item.code === "broken-relative-link" && item.message.includes("notes_(v1)"))
    ).toEqual([]);
  });

  test("D12b_cli_verify_sync_core-13: partial custom pack skills directory falls back to official core skills", async () => {
    const fakeRepo = await makeTempDir("avw-f1b-13-repo-");
    await fs.writeFile(path.join(fakeRepo, "WORKFLOW_OVERVIEW.md"), "# overview\n", "utf8");
    await fs.outputFile(path.join(fakeRepo, "packs", "official-ai-video", "pack.yaml"), "name: official-ai-video\n", "utf8");
    for (const skillName of CORE_AGENT_SKILL_NAMES) {
      await fs.outputFile(
        path.join(fakeRepo, "packs", "official-ai-video", "skills", skillName, "SKILL.md"),
        `# official ${skillName}\n`,
        "utf8"
      );
    }
    await fs.outputFile(path.join(fakeRepo, "packs", "custom-partial", "pack.yaml"), "name: custom-partial\n", "utf8");
    await fs.outputFile(
      path.join(fakeRepo, "packs", "custom-partial", "skills", "film-workflow", "SKILL.md"),
      "# custom override film-workflow\n",
      "utf8"
    );

    const { projectRoot } = await createMinimalProject("avw-f1b-13-proj-");
    await syncProject({ repoRoot: fakeRepo, projectRoot, ide: "codex", pack: "custom-partial" });

    const status = await inspectProjectIdeSyncStatus(projectRoot, "codex");
    expect(status.agentSkillsReady).toBe(true);
    expect(
      await fs.readFile(path.join(projectRoot, ".agents", "skills", "film-workflow", "SKILL.md"), "utf8")
    ).toContain("custom override film-workflow");
  });

  test("D12b_cli_verify_sync_core-14: tryRecoverStaleLock does not delete a fresh .recover lock replacing a stale one", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-14-");
    const avwDir = path.join(projectRoot, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".write.lock");
    const recoverPath = `${lockPath}.recover`;
    const oldTime = new Date(Date.now() - 60_000);
    await fs.writeFile(lockPath, JSON.stringify({ pid: 999_999, host: os.hostname(), token: "dead" }), "utf8");
    await fs.utimes(lockPath, oldTime, oldTime);
    await fs.writeFile(recoverPath, JSON.stringify({ pid: 999_999, host: os.hostname(), token: "stale" }), "utf8");
    await fs.utimes(recoverPath, oldTime, oldTime);

    const origLstat = fsp.lstat.bind(fsp) as (
      target: Parameters<typeof fsp.lstat>[0],
      options?: Parameters<typeof fsp.lstat>[1]
    ) => ReturnType<typeof fsp.lstat>;
    let injectedFreshRecover = false;
    vi.spyOn(fsp, "lstat").mockImplementation((async (
      target: Parameters<typeof fsp.lstat>[0],
      options?: Parameters<typeof fsp.lstat>[1]
    ) => {
      const stat = await origLstat(target, options);
      if (!injectedFreshRecover && path.resolve(String(target)) === path.resolve(recoverPath)) {
        injectedFreshRecover = true;
        const freshTmp = `${recoverPath}.fresh`;
        await fs.writeFile(
          freshTmp,
          JSON.stringify({ pid: process.pid, host: os.hostname(), token: "fresh-contender-a" }),
          "utf8"
        );
        await fs.rename(freshTmp, recoverPath);
      }
      return stat;
    }) as typeof fsp.lstat);

    await expect(
      withProjectFileLock(projectRoot, "project-write", async () => "ok", {
        timeoutMs: 80,
        pollMs: 25,
        staleMs: 1_000,
        isPidAlive: () => false
      })
    ).rejects.toThrow();

    expect(injectedFreshRecover).toBe(true);
    expect(await fs.pathExists(recoverPath)).toBe(true);
    const surviving = JSON.parse(await fs.readFile(recoverPath, "utf8")) as { token?: string };
    expect(surviving.token).toBe("fresh-contender-a");
  });

  test("CF1 #10: tryRecoverStaleLock does not unlink fresh recover tombstone when fsp.link fails", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-10-");
    const avwDir = path.join(projectRoot, ".cranefilm");
    await fs.ensureDir(avwDir);
    const lockPath = path.join(avwDir, ".write.lock");
    const recoverPath = `${lockPath}.recover`;
    const oldTime = new Date(Date.now() - 60_000);
    await fs.writeFile(lockPath, JSON.stringify({ pid: 999_999, host: os.hostname(), token: "dead" }), "utf8");
    await fs.utimes(lockPath, oldTime, oldTime);
    await fs.writeFile(recoverPath, JSON.stringify({ pid: 999_999, host: os.hostname(), token: "stale" }), "utf8");
    await fs.utimes(recoverPath, oldTime, oldTime);

    const origLstat = fsp.lstat.bind(fsp) as (
      target: Parameters<typeof fsp.lstat>[0],
      options?: Parameters<typeof fsp.lstat>[1]
    ) => ReturnType<typeof fsp.lstat>;
    let injectedFreshRecover = false;
    vi.spyOn(fsp, "lstat").mockImplementation((async (
      target: Parameters<typeof fsp.lstat>[0],
      options?: Parameters<typeof fsp.lstat>[1]
    ) => {
      const stat = await origLstat(target, options);
      if (!injectedFreshRecover && path.resolve(String(target)) === path.resolve(recoverPath)) {
        injectedFreshRecover = true;
        const freshTmp = `${recoverPath}.fresh`;
        await fs.writeFile(
          freshTmp,
          JSON.stringify({ pid: process.pid, host: os.hostname(), token: "fresh-no-link" }),
          "utf8"
        );
        await fs.rename(freshTmp, recoverPath);
      }
      return stat;
    }) as typeof fsp.lstat);

    // Case 1: ENOTSUP (no hardlink support) with vacant recoverPath -> safely renamed back to recoverPath
    vi.spyOn(fsp, "link").mockRejectedValueOnce(
      Object.assign(new Error("ENOTSUP simulated"), { code: "ENOTSUP" })
    );
    await expect(
      withProjectFileLock(projectRoot, "project-write", async () => "ok", {
        timeoutMs: 80,
        pollMs: 25,
        staleMs: 1_000,
        isPidAlive: () => false
      })
    ).rejects.toThrow();
    expect(await fs.pathExists(recoverPath)).toBe(true);
    expect((JSON.parse(await fs.readFile(recoverPath, "utf8")) as { token?: string }).token).toBe("fresh-no-link");

    // Case 2: EEXIST during link (competing process created recoverPath) -> tombstone is preserved (not silently unlinked)
    await fs.utimes(recoverPath, oldTime, oldTime);
    injectedFreshRecover = false;
    vi.spyOn(fsp, "link").mockImplementationOnce(async () => {
      await fs.writeFile(
        recoverPath,
        JSON.stringify({ pid: process.pid, host: os.hostname(), token: "competing-holder" }),
        "utf8"
      );
      throw Object.assign(new Error("EEXIST simulated"), { code: "EEXIST" });
    });
    await expect(
      withProjectFileLock(projectRoot, "project-write", async () => "ok", {
        timeoutMs: 80,
        pollMs: 25,
        staleMs: 1_000,
        isPidAlive: () => false
      })
    ).rejects.toThrow();
    const entries = await fs.readdir(avwDir);
    const tombstones = entries.filter((name) => name.startsWith(".write.lock.recover.stale."));
    expect(tombstones.length).toBeGreaterThanOrEqual(1);
    const tombContent = JSON.parse(await fs.readFile(path.join(avwDir, tombstones[0]!), "utf8")) as { token?: string };
    expect(tombContent.token).toBe("fresh-no-link");
    expect((JSON.parse(await fs.readFile(recoverPath, "utf8")) as { token?: string }).token).toBe("competing-holder");
  });

  test("D12b_cli_verify_sync_core-15: validateSafeDirectoryName rejects Windows reserved names with trailing space before extension", () => {
    expect(() => validateSafeDirectoryName("CON .txt", "Project name")).toThrow(/reserved name/i);
    expect(() => validateSafeDirectoryName("NUL  .md", "Pack name")).toThrow(/reserved name/i);
  });

  test("D12b_cli_verify_sync_core-16: createProject rejects projectName > 120 chars before creating staging dirs", async () => {
    const base = await makeTempDir("avw-f1b-16-");
    const longName = "a".repeat(121);
    await expect(
      createProject({
        targetRoot: base,
        projectName: longName,
        pack: "official-ai-video",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "seedance"
      })
    ).rejects.toThrow(/120/);
    expect(await fs.readdir(base)).toEqual([]);
  });

  test("D12b_cli_verify_sync_core-17: legacyKeyframeNumber parses English keyframe-NN filenames", () => {
    expect(legacyKeyframeNumber("shot-001-keyframe-02.md")).toBe(2);
    expect(legacyKeyframeNumber("shot-001-keyframe-03.md")).toBe(3);
    expect(legacyKeyframeNumber("镜头-015-关键帧-04.md")).toBe(4);
  });

  test("D12b_cli_verify_sync_core-18: analyzeImpact preserves shotId on D64 anchored dispatch-sheet reviewCandidates", async () => {
    const { projectRoot } = await createMinimalProject("avw-f1b-18-");
    const keyword = "独有触发词九八七";
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "00_镜头-001.md"),
      `# 镜头 001：${keyword}\n\n- 观看顺序：1\n- 目标时长：12秒\n`,
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "分镜-01.md"),
      "# 分镜-01：开场\n\n## 一、本段正文（画面与动作）\n\n平淡开场。\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ...STEP5_PROMPT_SHEET_REL_PATH.split("/")),
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "### 镜头 001",
        "```text",
        "平淡开场，无关键词。",
        "```",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n"),
      "utf8"
    );

    const impact = await analyzeImpact(projectRoot, keyword);
    const anchoredCandidate = impact.reviewCandidates.find(
      (item) => item.relPath === `${STEP5_PROMPT_SHEET_REL_PATH}#shot-001`
    );
    expect(anchoredCandidate).toBeDefined();
    expect(anchoredCandidate?.shotId).toBe("shot-001");
    expect(anchoredCandidate?.groupId).toBe("group-001");
  });
});
