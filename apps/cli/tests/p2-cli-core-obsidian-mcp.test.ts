import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { CliUserError, isCliUserError } from "../src/lib/cli-errors.js";
import {
  addDeviation,
  removeDeviation,
  removeShotMode,
  setShotMode,
  setWorkflowMode
} from "../src/lib/deviations.js";
import { analyzeImpact } from "../src/lib/impact.js";
import { createProject } from "../src/lib/init.js";
import { writeState } from "../src/lib/libtv/project-binding.js";
import { buildMcpContext, buildMcpLibtvContext } from "../src/lib/mcp/context.js";
import {
  buildMcpResources,
  buildStaticMcpResources,
  DYNAMIC_MCP_RESOURCE_DESCRIPTORS,
  listStaticMcpResourceDescriptors
} from "../src/lib/mcp/resources.js";
import { buildMcpReviewQueueStatus, buildMcpTools } from "../src/lib/mcp/tools.js";
import { mediaRecordPath, renderMediaRecord, type MediaRecord } from "../src/lib/media-records.js";
import { validateSafeDirectoryName } from "../src/lib/name-validation.js";
import { assertCanCreatePackScaffold } from "../src/lib/new-pack.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import { projectionManifestPath, readProjectionManifest } from "../src/lib/obsidian/manifest.js";
import { renderGeneratedWorkflowNote } from "../src/lib/obsidian/markdown.js";
import {
  buildMediaReviewDisplay,
  renderMediaReviewFiles,
  UNSAFE_MEDIA_PATH_PLACEHOLDER
} from "../src/lib/obsidian/media-viewer.js";
import { sanitizeVaultFileName, sanitizeWikiLinkAlias } from "../src/lib/obsidian/paths.js";
import { mediaReviewIndexPath, mediaReviewPagePath } from "../src/lib/obsidian/routes.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";
import { validateProjectConfigData } from "../src/lib/project-config.js";
import { assertCanInitializeProject } from "../src/lib/project-root.js";
import {
  acceptReviewFiles,
  createReviewAnnotation,
  dismissReviewFiles,
  initReviewBaseline,
  listReviewAnnotations,
  pushReviewBatch,
  revertReviewFiles
} from "../src/lib/review-queue.js";
import { assertSingleObsidianTarget } from "../src/lib/view-layer.js";
import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";

const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const bundleOutDir = path.join(cliRoot, "dist-p2-cli-core-test");
let cliEntry = "";
const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createMinimalProject(prefix: string): Promise<string> {
  const parent = await makeTempDir(prefix);
  return createProject({
    targetRoot: parent,
    projectName: "demo-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
}

function runCli(args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: options?.cwd ?? repoRoot,
      env: options?.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.stdin.end();
    child.on("close", (code) => {
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

beforeAll(async () => {
  await fs.remove(bundleOutDir);
  await build({
    cwd: cliRoot,
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    outDir: bundleOutDir,
    silent: true,
    target: "es2022",
    tsconfig: "tsconfig.json"
  } as any);
  cliEntry = path.join(bundleOutDir, "index.js");
}, 60_000);

afterAll(async () => {
  await fs.remove(bundleOutDir);
});

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("U-115: new-pack and project-root containment & symlink guards", () => {
  async function makeFakeToolRepo(): Promise<string> {
    const fakeRepo = await makeTempDir("cranefilm-u115-repo-");
    await fs.writeJson(path.join(fakeRepo, "package.json"), { name: "cranefilm-root" });
    await fs.ensureDir(path.join(fakeRepo, "apps", "cli"));
    await fs.ensureDir(path.join(fakeRepo, "packs", "official-ai-video"));
    await fs.ensureDir(path.join(fakeRepo, "scripts"));
    await fs.ensureDir(path.join(fakeRepo, "examples"));
    await fs.ensureDir(path.join(fakeRepo, ".github"));
    return fakeRepo;
  }

  test("assertCanCreatePackScaffold blocks scripts/, examples/, .github/, and existing projects", async () => {
    const fakeRepo = await makeFakeToolRepo();
    for (const sub of ["scripts", "examples", ".github"]) {
      await expect(assertCanCreatePackScaffold(path.join(fakeRepo, sub), fakeRepo)).rejects.toThrow("--allow-in-tool-repo");
    }
    await expect(
      assertCanCreatePackScaffold(path.join(fakeRepo, "packs"), fakeRepo, { allowInToolRepo: true })
    ).resolves.toBeUndefined();
    // Tool repo root is always refused even with --allow-in-tool-repo.
    await expect(
      assertCanCreatePackScaffold(fakeRepo, fakeRepo, { allowInToolRepo: true })
    ).rejects.toThrow("tool repository");

    const existingProject = await createMinimalProject("cranefilm-u115-proj-");
    await expect(
      assertCanCreatePackScaffold(path.join(existingProject, "01_概念策划"), fakeRepo, { allowInToolRepo: true })
    ).rejects.toThrow("existing cranefilm project");
  });

  test("symlinked targetRoot pointing inside tool repo or existing project is blocked by init and new-pack", async () => {
    const fakeRepo = await makeFakeToolRepo();
    const existingProject = await createMinimalProject("cranefilm-u115-link-proj-");
    const outer = await makeTempDir("cranefilm-u115-outer-");

    const repoLink = path.join(outer, "link-to-scripts");
    await fs.symlink(path.join(fakeRepo, "scripts"), repoLink, process.platform === "win32" ? "junction" : "dir");
    await expect(assertCanInitializeProject(repoLink, "new-proj")).rejects.toThrow("tool repository");
    await expect(assertCanCreatePackScaffold(repoLink, fakeRepo)).rejects.toThrow("--allow-in-tool-repo");

    const projectLink = path.join(outer, "link-to-project");
    await fs.symlink(existingProject, projectLink, process.platform === "win32" ? "junction" : "dir");
    await expect(assertCanInitializeProject(projectLink, "nested-proj")).rejects.toThrow("nested project");
    await expect(assertCanCreatePackScaffold(projectLink, fakeRepo)).rejects.toThrow("existing cranefilm project");
  });
});

describe("U-117: YAML __proto__ stripping, size limit, and libtv.targets schema", () => {
  test("parseYaml strips __proto__ recursively, preserves benign keys, and enforces maxBytes", () => {
    const parsed = parseYaml<Record<string, unknown>>(
      [
        "__proto__:",
        "  polluted: true",
        "nested:",
        "  __proto__:",
        "    evil: 1",
        "  prototype: ok",
        "items:",
        "  - __proto__:",
        "      bad: 2",
        "    keep: yes"
      ].join("\n")
    );
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(false);
    const assigned = Object.assign({}, parsed) as Record<string, unknown>;
    expect(Object.getPrototypeOf(assigned)).toBe(Object.prototype);
    expect("polluted" in assigned).toBe(false);

    const nested = parsed.nested as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(nested, "__proto__")).toBe(false);
    expect(nested.prototype).toBe("ok");

    const firstItem = (parsed.items as Array<Record<string, unknown>>)[0]!;
    expect(Object.prototype.hasOwnProperty.call(firstItem, "__proto__")).toBe(false);
    expect(firstItem.keep).toBe("yes");

    try {
      parseYaml("a: " + "x".repeat(200), { maxBytes: 64 });
      expect.unreachable("Expected yaml-too-large error");
    } catch (error) {
      expect(isCliUserError(error)).toBe(true);
      expect((error as CliUserError).code).toBe("yaml-too-large");
    }
  });

  test("validateProjectConfigData rejects forbidden libtv.targets keys constructor and prototype", () => {
    const baseConfig = {
      projectName: "demo",
      pack: "official-ai-video",
      ide: "codex",
      platforms: { image: { default: "openai" }, video: { default: "seedance" } },
      workflow: { enhanced_flow: { enabled: true } }
    };
    for (const badKey of ["constructor", "prototype"]) {
      const res = validateProjectConfigData({
        ...baseConfig,
        libtv: {
          targets: {
            [badKey]: { model: "mj-v8.2" }
          }
        }
      });
      expect(res.config).toBeNull();
      expect(res.issues.length).toBeGreaterThan(0);
    }
  });
});

describe("U-116: CLI name validation, CliUserError parity, mutually exclusive flags, --json & argvHasJsonFlag", () => {
  test("validateSafeDirectoryName rejects superscript reserved names and >120 chars", () => {
    for (const reserved of ["COM\u00b9", "COM\u00b2", "COM\u00b3", "LPT\u00b9", "LPT\u00b2", "LPT\u00b3"]) {
      expect(() => validateSafeDirectoryName(reserved, "Project name")).toThrow(CliUserError);
    }
    expect(() => validateSafeDirectoryName("a".repeat(121), "Project name")).toThrow(CliUserError);
    expect(validateSafeDirectoryName("a".repeat(120), "Project name")).toBe("a".repeat(120));
  });

  test("view-layer, deviations, and impact throw CliUserError with structured duplicate code", async () => {
    expect(() => assertSingleObsidianTarget({ targetLabel: "--vault" })).toThrow(CliUserError);
    expect(() =>
      assertSingleObsidianTarget({ outRoot: "/tmp/v", inProjectView: true, targetLabel: "--vault" })
    ).toThrow(CliUserError);

    const projectRoot = await createMinimalProject("cranefilm-u116-err-");
    await expect(analyzeImpact(projectRoot, "   ")).rejects.toBeInstanceOf(CliUserError);

    await addDeviation(projectRoot, { rule: "missing-character-triview", scope: "02_世界设定" });
    try {
      await addDeviation(projectRoot, { rule: "missing-character-triview", scope: "02_世界设定" });
      expect.unreachable("Expected duplicate deviation CliUserError");
    } catch (error) {
      expect(error).toBeInstanceOf(CliUserError);
      expect((error as CliUserError).code).toBe("deviation-already-exists");
    }
    await expect(removeDeviation(projectRoot, "missing-rule")).rejects.toBeInstanceOf(CliUserError);
    await expect(setShotMode(projectRoot, "", "standard")).rejects.toBeInstanceOf(CliUserError);
    await expect(removeShotMode(projectRoot, "shot-999")).rejects.toBeInstanceOf(CliUserError);
    await expect(setWorkflowMode(projectRoot, "standard")).resolves.toMatchObject({ mode: "standard" });
  });

  test("CLI rejects contradictory flags, parses option value '--json' safely, emits JSON on key commands, and writes content check failures to stderr", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u116-cli-");

    // 1. Mutually exclusive / dependent flag checks
    const docRes = await runCli(["doctor", "--project", projectRoot, "--threshold-seconds", "10", "--json"]);
    expect(docRes.code).not.toBe(0);
    expect(JSON.parse(docRes.stdout)).toMatchObject({ ok: false, error: { code: "cli-user-error" } });

    const impactRes = await runCli(["impact", "--project", projectRoot, "--image", "node-1", "keyword", "--json"]);
    expect(impactRes.code).not.toBe(0);
    expect(JSON.parse(impactRes.stdout)).toMatchObject({ ok: false, error: { code: "cli-user-error" } });

    const verifyStrictRes = await runCli(["verify", "--project", projectRoot, "--ide", "codex", "--interactive", "--strict"]);
    expect(verifyStrictRes.code).not.toBe(0);
    expect(verifyStrictRes.stderr).toContain("--interactive");

    const verifyJsonRes = await runCli(["verify", "--project", projectRoot, "--ide", "codex", "--interactive", "--json"]);
    expect(verifyJsonRes.code).not.toBe(0);
    expect(JSON.parse(verifyJsonRes.stdout)).toMatchObject({ ok: false, error: { code: "cli-user-error" } });

    // 2. Option value equal to "--json" must NOT activate jsonFromArgv
    const optValRes = await runCli(["review", "push", "--project", projectRoot, "--title", "--json"]);
    expect(optValRes.code).not.toBe(0);
    expect(optValRes.stdout.trim()).toBe("");
    expect(optValRes.stderr.length).toBeGreaterThan(0);

    const optValEqRes = await runCli(["review", "push", "--project", projectRoot, "--title=--json"]);
    expect(optValEqRes.code).not.toBe(0);
    expect(optValEqRes.stdout.trim()).toBe("");
    expect(optValEqRes.stderr).toContain("--summary");

    // 3. Structured JSON output on init, sync, new-pack, roughcut plan, verify-obsidian
    const workspace = await makeTempDir("cranefilm-u116-json-cmds-");
    const initRes = await runCli(
      ["init", "--name", "json-proj", "--ide", "codex", "--image", "openai", "--video", "seedance", "--start-from", "script", "--json"],
      { cwd: workspace }
    );
    expect(initRes.code).toBe(0);
    expect(JSON.parse(initRes.stdout)).toMatchObject({ ok: true, projectName: "json-proj", ide: "codex" });

    const createdProject = path.join(workspace, "json-proj");
    const syncRes = await runCli(["sync", "--project", createdProject, "--ide", "codex", "--json"]);
    expect(syncRes.code).toBe(0);
    expect(JSON.parse(syncRes.stdout)).toMatchObject({ ok: true, ide: "codex" });

    const packRes = await runCli(["new-pack", "--name", "json-pack", "--json"], { cwd: workspace });
    expect(packRes.code).toBe(0);
    expect(JSON.parse(packRes.stdout)).toMatchObject({ ok: true, packName: "json-pack" });

    const roughcutRes = await runCli(["roughcut", "plan", "--project", createdProject, "--json"]);
    expect(roughcutRes.code).toBe(0);
    expect(JSON.parse(roughcutRes.stdout)).toMatchObject({ ok: true });

    const vaultOut = path.join(workspace, "vault");
    await exportObsidianVault({ projectRoot: createdProject, outRoot: vaultOut, force: true, includePluginRecipes: true });
    const obsVerifyRes = await runCli(["verify-obsidian", "--project", createdProject, "--vault", vaultOut, "--json"]);
    expect(obsVerifyRes.code).toBe(0);
    expect(JSON.parse(obsVerifyRes.stdout)).toMatchObject({ ok: true, issues: [] });

    // 4. content check failure prints to stderr, not stdout
    await fs.remove(path.join(createdProject, "03_分镜与镜头", "00_镜头总表.md"));
    const contentCheckRes = await runCli(["content", "check", "--project", createdProject]);
    expect(contentCheckRes.code).not.toBe(0);
    expect(contentCheckRes.stdout.trim()).toBe("");
    expect(contentCheckRes.stderr).toContain("[");
  }, 60_000);
});

describe("U-126 & U-127: Obsidian wikilink/frontmatter/unsafe-path redaction & verify-obsidian hardening", () => {
  test("sanitizes wikilink metacharacters, quotes frontmatter sourcePath, and redacts unsafe media paths", async () => {
    expect(sanitizeVaultFileName("frame[v2]#1^a.md")).not.toMatch(/[\[\]#^]/u);
    expect(sanitizeVaultFileName("COM\u00b9")).toBe("_COM\u00b9");
    expect(sanitizeWikiLinkAlias("[主角]阿岚 | 青年\n第二行")).toBe("［主角］阿岚 ｜ 青年 第二行");
    expect(mediaReviewPagePath("character", "COM\u00b9", "view[1]#a^b")).not.toMatch(/[\[\]#^]/u);

    const projectRoot = await createMinimalProject("cranefilm-u126-obs-");
    const entityId = "chr-0123456789abcdef01234567";
    // 1. Step 1 doc with `#` in filename -> quoted frontmatter 源文件路径 & clean export + verify
    await fs.writeFile(
      path.join(projectRoot, "01_概念策划", "第1集 #初稿.md"),
      "# 第1集初稿\n\n测试含井号文件名的前置元信息引号与投影校验。\n",
      "utf8"
    );
    const outRoot = await makeTempDir("cranefilm-u126-vault-");
    const exported = await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });
    const draftProjection = exported.files.find((file) => file.sourcePath === "01_概念策划/第1集 #初稿.md");
    expect(draftProjection).toBeDefined();
    expect(draftProjection!.content).toContain('源文件路径: "01_概念策划/第1集 #初稿.md"');
    const verifyResult = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(verifyResult).toEqual({ ok: true, issues: [] });

    // 2. Entity wikilink alias with `[` `]` `|` is sanitized safely
    const renderedNote = renderGeneratedWorkflowNote(
      {
        sourcePath: "01_概念策划/第1集 #初稿.md",
        sourceKind: "concept",
        step: 1,
        title: "第1集初稿"
      },
      `# 第1集初稿\n\n测试引用 [@[主角]阿岚 | 青年](ref:${entityId})。\n`,
      "demo-project",
      [],
      new Map([[entityId, "01_阶段审核/02_世界设定/角色/阿岚/00_阿岚"]]),
      projectRoot
    );
    expect(renderedNote).toContain("[[01_阶段审核/02_世界设定/角色/阿岚/00_阿岚|@［主角］阿岚 ｜ 青年]]");
    expect(renderedNote).toContain('源文件路径: "01_概念策划/第1集 #初稿.md"');

    // 3. Media record with unsafe absolute path redacts raw path & sanitizes wikilink metacharacters
    const fakeAbs = ["C:", "Users", "demo", "secret.png"].join("\\");
    const badRecord: MediaRecord = {
      identity: { category: "character", objectId: "阿岚", purpose: "三视图" },
      displayName: "[主角]阿岚 | 青年",
      source: "imported",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "frame[v2]#1^a.png",
          relativePath: fakeAbs,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true
        }
      ],
      currentSelection: "v001_c01",
      createdAt: "2026-12-26T00:00:00Z",
      updatedAt: "2026-12-26T00:00:00Z"
    };
    const recAbs = path.join(projectRoot, ...mediaRecordPath(badRecord.identity).split("/"));
    await fs.ensureDir(path.dirname(recAbs));
    await fs.writeFile(recAbs, renderMediaRecord(badRecord), "utf8");

    const mediaDisplay = await buildMediaReviewDisplay(projectRoot);
    const mediaFiles = await renderMediaReviewFiles(projectRoot, mediaDisplay);
    const mediaPagePath = mediaReviewPagePath("character", "阿岚", "三视图");
    const mediaPage = mediaFiles.find((file) => file.vaultPath === mediaPagePath)?.content ?? "";
    const mediaIndex = mediaFiles.find((file) => file.vaultPath === mediaReviewIndexPath)?.content ?? "";
    expect(mediaPage).toContain(UNSAFE_MEDIA_PATH_PLACEHOLDER);
    expect(mediaPage).not.toContain("demo");
    expect(mediaPage).not.toContain("secret.png");
    expect(mediaIndex).toContain("| [主角]阿岚 ｜ 青年 |");
  });

  test("verifyObsidianVault detects unprojected new source files, broken canvas subpaths, invalid frontmatter, cursor/UNC/home paths, and symlinked vault/manifest", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u127-obs-");
    const outRoot = await makeTempDir("cranefilm-u127-vault-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });
    expect((await verifyObsidianVault({ projectRoot, vaultRoot: outRoot })).ok).toBe(true);

    // 1. Adding a new unprojected source file triggers obsidian-view-stale
    const newDoc = path.join(projectRoot, "01_概念策划", "新补充设定.md");
    await fs.writeFile(newDoc, "# 新补充设定\n\n未重新导出的文稿。\n", "utf8");
    const staleRes = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "obsidian-view-stale", path: "01_概念策划/新补充设定.md" })])
    );
    await fs.remove(newDoc);

    // 2. Broken canvas subpath fails verification
    const reviewMapPath = path.join(outRoot, "03_审阅工具", "全局画布", "审阅地图.canvas");
    const originalCanvas = await fs.readFile(reviewMapPath, "utf8");
    const canvasObj = JSON.parse(originalCanvas) as { nodes: Array<Record<string, unknown>>; edges: unknown[] };
    canvasObj.nodes.push({
      id: "bad-subpath",
      type: "file",
      file: "00_开始审阅/00_项目首页.md",
      subpath: "#完全不存在的标题",
      x: 0,
      y: 0,
      width: 200,
      height: 120
    });
    await fs.writeJson(reviewMapPath, canvasObj, { spaces: 2 });
    const badSubpathRes = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(badSubpathRes.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-canvas-json", message: expect.stringContaining("subpath") })])
    );
    await fs.writeFile(reviewMapPath, originalCanvas, "utf8");

    // 3. Invalid YAML frontmatter on generated note reports invalid-obsidian-frontmatter
    const homeRel = "00_开始审阅/00_项目首页.md";
    const homeAbs = path.join(outRoot, ...homeRel.split("/"));
    const originalHome = await fs.readFile(homeAbs, "utf8");
    const brokenFm = "---\n标题: [unclosed\n---\n\n# 首页\n";
    await fs.writeFile(homeAbs, brokenFm, "utf8");
    const badFmRes = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(badFmRes.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-frontmatter", path: homeRel })])
    );
    await fs.writeFile(homeAbs, originalHome, "utf8");

    // 4. cursor://, UNC \\server\share, and macOS user-home paths are flagged; https://example.com/Users/guide is NOT
    const safeNote = path.join(outRoot, "04_个人笔记", "url-check.md");
    await fs.ensureDir(path.dirname(safeNote));
    await fs.writeFile(safeNote, "# Check\n\nSee https://example.com/Users/guide and [file](<../00_开始审阅/00_项目首页.md> \"title\").\n", "utf8");
    expect((await verifyObsidianVault({ projectRoot, vaultRoot: outRoot })).ok).toBe(true);

    for (const badText of [
      "Open cursor://file/demo/a.md",
      "Share \\\\fileserver\\share\\clip.mp4",
      `Local ${["", "Users", "demo", "clip.mp4"].join("/")}`
    ]) {
      await fs.writeFile(safeNote, `# Bad\n\n${badText}\n`, "utf8");
      const res = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
      expect(res.issues, badText).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "obsidian-absolute-link", path: "04_个人笔记/url-check.md" })])
      );
    }
    await fs.remove(safeNote);

    // 5. Symlinked vaultRoot rejected by verifyObsidianVault; symlinked manifest rejected by readProjectionManifest
    const linkParent = await makeTempDir("cranefilm-u127-link-");
    const linkedVault = path.join(linkParent, "vault-link");
    await fs.symlink(outRoot, linkedVault, process.platform === "win32" ? "junction" : "dir");
    const symlinkVaultRes = await verifyObsidianVault({ projectRoot, vaultRoot: linkedVault });
    expect(symlinkVaultRes.ok).toBe(false);
    expect(symlinkVaultRes.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "obsidian-vault-not-directory" })])
    );

    const manifestBackup = await fs.readFile(path.join(outRoot, projectionManifestPath), "utf8");
    const externalManifest = path.join(linkParent, "external-manifest.json");
    await fs.writeFile(externalManifest, manifestBackup, "utf8");
    await fs.remove(path.join(outRoot, projectionManifestPath));
    try {
      await fs.symlink(externalManifest, path.join(outRoot, projectionManifestPath), "file");
      await expect(readProjectionManifest(outRoot)).rejects.toThrow(CliUserError);
    } catch (error) {
      // On Windows without Developer Mode, file symlinks may fail with EPERM; skip only that assertion.
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EPERM") {
        throw error;
      }
    }
  });
});

describe("U-128: review-queue baseline pre-check, partial/dismiss annotation reopen, and symlink guard", () => {
  test("pushReviewBatch with --resolves aborts BEFORE initializing baseline when annotations file is corrupt", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u128-corrupt-");
    // createProject initializes a baseline by default; remove it to simulate a project with no baseline yet.
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
    const annPath = path.join(projectRoot, ".cranefilm", "review-annotations.json");
    await fs.ensureDir(path.dirname(annPath));
    await fs.writeFile(annPath, "{ broken json", "utf8");

    await expect(
      pushReviewBatch({
        projectRoot,
        title: "尝试核销",
        summary: "工单损坏时不应初始化基线",
        resolves: ["ANN-001"]
      })
    ).rejects.toThrow();

    await expect(
      fs.pathExists(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"))
    ).resolves.toBe(false);
  });

  test("partial revert and dismissReviewFiles reopen matching annotations without LockOrderViolationError", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u128-reopen-");
    const fileA = "01_概念策划/故事内核.md";
    const fileB = "01_概念策划/00_决策记录.md";
    await initReviewBaseline(projectRoot);

    const annA = await createReviewAnnotation(projectRoot, {
      relPath: fileA,
      instruction: "把主角动机写更具体"
    });
    const annB = await createReviewAnnotation(projectRoot, {
      relPath: fileB,
      instruction: "补充核心受众说明"
    });

    await fs.appendFile(path.join(projectRoot, ...fileA.split("/")), "\n补充主角动机细节。\n", "utf8");
    await fs.appendFile(path.join(projectRoot, ...fileB.split("/")), "\n补充核心受众定位。\n", "utf8");

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "双文件返修",
      summary: "同时响应两条批注",
      resolves: [annA.annotationId, annB.annotationId]
    });
    expect(pushed.resolvedAnnotationIds).toEqual(expect.arrayContaining([annA.annotationId, annB.annotationId]));

    // Keep fileB, revert fileA -> ONLY annA should reopen!
    await acceptReviewFiles(projectRoot, { batchId: pushed.batch.batchId, relPaths: [fileB] });
    const reverted = await revertReviewFiles(projectRoot, { batchId: pushed.batch.batchId, relPaths: [fileA] });
    expect(reverted.reopenedAnnotationIds).toEqual([annA.annotationId]);

    const afterPartial = await listReviewAnnotations(projectRoot, { includeResolved: true });
    expect(afterPartial.ok).toBe(true);
    if (afterPartial.ok) {
      expect(afterPartial.annotations.find((item) => item.id === annA.annotationId)?.status).toBe("open");
      expect(afterPartial.annotations.find((item) => item.id === annB.annotationId)?.status).toBe("resolved");
    }

    // Now push a second batch resolving annA, then dismiss it -> annA must reopen cleanly (no LockOrderViolationError)!
    await fs.appendFile(path.join(projectRoot, ...fileA.split("/")), "\n第二次修改。\n", "utf8");
    const pushed2 = await pushReviewBatch({
      projectRoot,
      title: "二次返修",
      summary: "再次响应 ANN-001",
      resolves: [annA.annotationId]
    });
    expect(pushed2.resolvedAnnotationIds).toEqual([annA.annotationId]);

    const dismissed = await dismissReviewFiles(projectRoot, { batchId: pushed2.batch.batchId, reason: "已过期" });
    expect(dismissed.batchResolved).toBe(true);
    expect(dismissed.reopenedAnnotationIds).toEqual([annA.annotationId]);

    const afterDismiss = await listReviewAnnotations(projectRoot, { includeResolved: true });
    expect(afterDismiss.ok).toBe(true);
    if (afterDismiss.ok) {
      expect(afterDismiss.annotations.find((item) => item.id === annA.annotationId)?.status).toBe("open");
    }
  });

  test("readPendingBatchOrThrow rejects symlinked batch JSON inside .cranefilm/review-queue/", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u128-symlink-");
    await initReviewBaseline(projectRoot);
    const outside = await makeTempDir("cranefilm-u128-outside-");
    const outsideBatch = path.join(outside, "fake-batch.json");
    await fs.writeJson(outsideBatch, {
      schemaVersion: 1,
      batchId: "batch-symlink-test",
      source: "external-push",
      status: "pending",
      title: "Fake",
      summary: "Fake",
      createdAt: "2026-12-26T00:00:00Z",
      files: []
    });
    const queueDir = path.join(projectRoot, ".cranefilm", "review-queue");
    await fs.ensureDir(queueDir);
    try {
      await fs.symlink(outsideBatch, path.join(queueDir, "batch-symlink-test.json"), "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EPERM") {
        return;
      }
      throw error;
    }

    await expect(dismissReviewFiles(projectRoot, { batchId: "batch-symlink-test" })).rejects.toThrow();
  });
});

describe("U-129: MCP stdout isolation, queue error/pagination handling, honest static resources, shotId validation & redaction", () => {
  test("cranefilm --json mcp-server writes ZERO bytes to stdout on startup failure", async () => {
    const missingDir = path.join(os.tmpdir(), `cranefilm-missing-mcp-${Date.now()}`);
    const res = await runCli(["--json", "mcp-server", "--project", missingDir]);
    expect(res.code).not.toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr.length).toBeGreaterThan(0);
  });

  test("buildMcpReviewQueueStatus clamps negative offset/limit and sets baselineCorrupt ONLY on baseline corruption", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u129-queue-");
    await initReviewBaseline(projectRoot);

    const healthy = await buildMcpReviewQueueStatus(projectRoot, { resolvedOffset: -5, resolvedLimit: 0 });
    expect(healthy.ok).toBe(true);
    expect(healthy.baselineStatus).toBe("ready");

    // Corrupt manifest.json -> baselineCorrupt MUST be true and negative offset clamped cleanly
    const manifestPath = path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json");
    await fs.writeFile(manifestPath, "{ invalid manifest", "utf8");
    const corrupt = await buildMcpReviewQueueStatus(projectRoot, { resolvedOffset: -10, resolvedLimit: 0 });
    expect(corrupt.ok).toBe(false);
    expect(corrupt.baselineCorrupt).toBe(true);
    expect(corrupt.baselineStatus).toBe("missing");
  });

  test("buildStaticMcpResources excludes fake empty dynamic stubs while descriptors still expose all 4 live URIs", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u129-res-");
    const ctx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const staticResources = buildStaticMcpResources(ctx);
    const allResources = buildMcpResources(ctx);
    const dynamicUris = new Set(DYNAMIC_MCP_RESOURCE_DESCRIPTORS.map((d) => d.uri));

    for (const uri of dynamicUris) {
      expect(staticResources.some((res) => res.uri === uri)).toBe(false);
      expect(allResources.some((res) => res.uri === uri)).toBe(false);
      expect(listStaticMcpResourceDescriptors("official-ai-video").some((d) => d.uri === uri)).toBe(true);
    }
  });

  test("get_shot_context rejects empty/whitespace shotId and MCP redacts signed URLs in config & libtv state", async () => {
    const projectRoot = await createMinimalProject("cranefilm-u129-redact-");
    const tools = buildMcpTools({ projectRoot, pack: "official-ai-video", ide: "codex" });
    const getShotTool = tools.find((tool) => tool.name === "get_shot_context");
    expect(getShotTool).toBeDefined();
    await expect(getShotTool!.handler({ shotId: "   " })).rejects.toThrow();

    // Add signed URLs into project.config.yaml & .libtv/state.json (merge cleanly into existing libtv block)
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const parsedCfg = parseYaml<Record<string, unknown>>(await fs.readFile(cfgPath, "utf8"));
    const existingLibtv =
      parsedCfg.libtv && typeof parsedCfg.libtv === "object" && !Array.isArray(parsedCfg.libtv)
        ? (parsedCfg.libtv as Record<string, unknown>)
        : {};
    parsedCfg.libtv = {
      ...existingLibtv,
      image_settings: {
        callback: "https://user:dummy_pass@cdn.example.invalid/hook?token=dummy_secret&x-signature=dummy_sig"
      }
    };
    await fs.writeFile(cfgPath, stringifyYaml(parsedCfg), "utf8");
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "https://cdn.example.invalid/canvas?token=dummy_secret_2",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          prompt: "p",
          referenceTokens: [],
          nodeId: "n1",
          status: "failed",
          taskId: "https://cdn.example.invalid/task?auth_key=dummy_key",
          generationError: "failed at https://cdn.example.invalid/out.png?x-signature=dummy_sig_3"
        }
      ],
      videos: [],
      updatedAt: "2026-12-26T00:00:00Z"
    });

    const ctx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const serializedCtx = JSON.stringify(ctx);
    expect(serializedCtx).not.toContain("dummy_secret");
    expect(serializedCtx).not.toContain("dummy_pass");
    expect(serializedCtx).not.toContain("dummy_sig");
    expect(serializedCtx).not.toContain("dummy_key");

    const libtvCtx = await buildMcpLibtvContext(projectRoot);
    const serializedLibtv = JSON.stringify(libtvCtx);
    expect(serializedLibtv).not.toContain("dummy_secret_2");
    expect(serializedLibtv).not.toContain("dummy_sig_3");
    expect(serializedLibtv).not.toContain("dummy_key");
  });
});
