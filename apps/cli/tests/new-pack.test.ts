import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { SUPPORTED_IDES } from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import { createPackScaffold, assertCanCreatePackScaffold } from "../src/lib/new-pack.js";
import { verifyProject } from "../src/lib/verify.js";
import { parseYaml } from "../src/lib/yaml.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

async function listFilesRelative(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symbolic link in scaffold: ${abs}`);
    }
    if (entry.isDirectory()) {
      files.push(...(await listFilesRelative(rootDir, abs)));
    } else if (entry.isFile()) {
      files.push(path.relative(rootDir, abs).split(path.sep).join("/"));
    }
  }
  return files.sort();
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("createPackScaffold", () => {
  test.each([
    "",
    "   ",
    ".",
    "..",
    "../escaped-pack",
    "..\\escaped-pack",
    "nested/pack",
    "nested\\pack",
    "C:\\pack",
    "\\\\server\\share",
    "CON",
    "trailing-dot.",
    "trailing-space ",
    "bad\u0000name",
    "bad\u001fname",
    "bad\u200bname"
  ])("rejects unsafe pack directory name %j", async (packName) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-name-"));
    tempRoots.push(root);
    const possibleTarget = path.resolve(root, packName);
    if (
      possibleTarget !== root &&
      possibleTarget.startsWith(`${root}${path.sep}`) &&
      !/[\u0000-\u001f\u007f]/.test(packName)
    ) {
      tempRoots.push(possibleTarget);
    }

    await expect(
      createPackScaffold({
        targetRoot: root,
        packName
      })
    ).rejects.toThrow();

    await expect(fs.pathExists(path.join(root, "pack.yaml"))).resolves.toBe(false);
  });

  test("rejects an existing file target without writing scaffold files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-file-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "custom-pack"), "keep me", "utf8");

    await expect(
      createPackScaffold({
        targetRoot: root,
        packName: "custom-pack"
      })
    ).rejects.toThrow("not a directory");

    await expect(fs.readFile(path.join(root, "custom-pack"), "utf8")).resolves.toBe("keep me");
  });

  test("rejects a non-empty target directory without overwriting user files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-non-empty-"));
    tempRoots.push(root);
    const packRoot = path.join(root, "custom-pack");
    await fs.ensureDir(packRoot);
    await fs.writeFile(path.join(packRoot, "README.md"), "# Existing pack\n", "utf8");

    await expect(
      createPackScaffold({
        targetRoot: root,
        packName: "custom-pack"
      })
    ).rejects.toThrow("not empty");

    await expect(fs.readFile(path.join(packRoot, "README.md"), "utf8")).resolves.toBe("# Existing pack\n");
    await expect(fs.pathExists(path.join(packRoot, "pack.yaml"))).resolves.toBe(false);
  });

  test("allows scaffolding into an existing empty directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-empty-"));
    tempRoots.push(root);
    const packRoot = path.join(root, "custom-pack");
    await fs.ensureDir(packRoot);

    await createPackScaffold({
      targetRoot: root,
      packName: "custom-pack"
    });

    await expect(fs.pathExists(path.join(packRoot, "pack.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(packRoot, "checks", "required-files.yaml"))).resolves.toBe(true);
  });

  test("creates a new workflow pack scaffold with checks and Step 6 templates", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-"));
    tempRoots.push(root);

    await createPackScaffold({
      targetRoot: root,
      packName: "custom-pack"
    });

    const packRoot = path.join(root, "custom-pack");
    await expect(fs.pathExists(path.join(packRoot, "pack.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(packRoot, "checks", "required-files.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(packRoot, "templates", "06_执行计划", "02_视频执行计划.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(packRoot, "templates", "07_发布物料", "00_发布总表.md"))).resolves.toBe(true);
  });

  test("U-015: scaffolds/workflow-pack matches new-pack output and official check/template contracts", async () => {
    const scaffoldRoot = path.join(repoRoot, "scaffolds", "workflow-pack");
    const officialChecksRoot = path.join(repoRoot, "packs", "official-ai-video", "checks");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-parity-"));
    tempRoots.push(root);

    await createPackScaffold({ targetRoot: root, packName: "parity-pack" });
    const generatedRoot = path.join(root, "parity-pack");

    // Obsolete English template directories must not exist in scaffold or generated output
    for (const base of [scaffoldRoot, generatedRoot]) {
      expect(await fs.pathExists(path.join(base, "templates", "06_execution_plan"))).toBe(false);
      expect(await fs.pathExists(path.join(base, "templates", "07_publish_materials"))).toBe(false);
    }

    const scaffoldFiles = await listFilesRelative(scaffoldRoot);
    const generatedFiles = await listFilesRelative(generatedRoot);
    expect(generatedFiles).toEqual(scaffoldFiles);

    for (const relPath of scaffoldFiles) {
      const scaffoldContent = await fs.readFile(path.join(scaffoldRoot, ...relPath.split("/")), "utf8");
      const generatedContent = await fs.readFile(path.join(generatedRoot, ...relPath.split("/")), "utf8");
      if (relPath !== "pack.yaml") {
        expect(generatedContent).toBe(scaffoldContent);
      }
      expect(scaffoldContent).not.toContain("03_分镜脚本/镜头组-001");
      expect(scaffoldContent).not.toContain("关键词：");
    }

    const overview = await fs.readFile(path.join(scaffoldRoot, "templates", "07_发布物料", "00_发布总表.md"), "utf8");
    expect(overview).toContain("## 一、平台清单与规格");
    expect(overview).toContain("## 四、发布前核对清单");
    expect(overview).not.toContain("- [x]");

    // Every checks/*.yaml top-level key set must match packs/official-ai-video/checks/*.yaml
    for (const checkFile of ["link-rules.yaml", "project-structure.yaml", "required-files.yaml", "sync-rules.yaml"]) {
      const officialKeys = Object.keys(
        parseYaml<Record<string, unknown>>(await fs.readFile(path.join(officialChecksRoot, checkFile), "utf8"))
      ).sort();
      const scaffoldKeys = Object.keys(
        parseYaml<Record<string, unknown>>(await fs.readFile(path.join(scaffoldRoot, "checks", checkFile), "utf8"))
      ).sort();
      expect(scaffoldKeys).toEqual(officialKeys);
    }
  });

  test("U-015: new-pack -> createProject -> verifyProject passes with zero issues across startFrom modes and all 4 IDEs", async () => {
    const packsDir = path.join(repoRoot, "packs");
    const uniquePackName = `u015-e2e-${process.pid}-${randomUUID().slice(0, 8)}`;
    const installedPackRoot = path.join(packsDir, uniquePackName);
    tempRoots.push(installedPackRoot);

    await createPackScaffold({ targetRoot: packsDir, packName: uniquePackName });

    const workspacesRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-u015-e2e-"));
    tempRoots.push(workspacesRoot);

    for (const ide of SUPPORTED_IDES) {
      for (const startFrom of ["research", "script"] as const) {
        const projectName = `proj-${ide}-${startFrom}`;
        const projectRoot = await createProject({
          targetRoot: workspacesRoot,
          projectName,
          pack: uniquePackName,
          ide,
          imagePlatform: "openai",
          videoPlatform: "seedance",
          startFrom
        });
        const verification = await verifyProject({ projectRoot, ide, pack: uniquePackName });
        expect(verification, `ide=${ide} startFrom=${startFrom}`).toEqual({ ok: true, issues: [] });
      }
    }
  }, 60_000);

  test("U-015: createPackScaffold rejects symlinked target pack directory and symlinked targetRoot", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-symlink-"));
    tempRoots.push(root);
    const outsideDir = path.join(root, "outside");
    await fs.ensureDir(outsideDir);

    const workspace = path.join(root, "workspace");
    await fs.ensureDir(workspace);
    const linkedPack = path.join(workspace, "linked-pack");
    await fs.symlink(outsideDir, linkedPack, process.platform === "win32" ? "junction" : "dir");

    await expect(
      createPackScaffold({ targetRoot: workspace, packName: "linked-pack" })
    ).rejects.toThrow(/symbolic link/iu);
    expect(await fs.readdir(outsideDir)).toEqual([]);

    const linkedParent = path.join(root, "linked-parent");
    await fs.symlink(outsideDir, linkedParent, process.platform === "win32" ? "junction" : "dir");
    await expect(
      createPackScaffold({ targetRoot: linkedParent, packName: "child-pack" })
    ).rejects.toThrow(/non-symlink directory/iu);
    expect(await fs.readdir(outsideDir)).toEqual([]);
  });
});

describe("assertCanCreatePackScaffold", () => {
  async function makeFakeToolRepo(): Promise<string> {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-guard-repo-"));
    tempRoots.push(repoRoot);
    await fs.writeFile(path.join(repoRoot, "package.json"), JSON.stringify({ name: "cranefilm" }), "utf8");
    await fs.ensureDir(path.join(repoRoot, "apps", "cli"));
    await fs.ensureDir(path.join(repoRoot, "packs", "official-ai-video"));
    return repoRoot;
  }

  test("refuses the tool repository root", async () => {
    const repoRoot = await makeFakeToolRepo();
    await expect(
      assertCanCreatePackScaffold(repoRoot, repoRoot)
    ).rejects.toThrow("tool repository");
  });

  test("refuses a target inside the source subtree by default without writing files", async () => {
    const repoRoot = await makeFakeToolRepo();
    const targetRoot = path.join(repoRoot, "packs");
    await expect(
      assertCanCreatePackScaffold(targetRoot, repoRoot)
    ).rejects.toThrow("--allow-in-tool-repo");
    await expect(fs.pathExists(path.join(targetRoot, "sneaky-pack"))).resolves.toBe(false);
  });

  test("allows an in-repo official pack when the escape flag is passed", async () => {
    const repoRoot = await makeFakeToolRepo();
    const targetRoot = path.join(repoRoot, "packs");
    await expect(
      assertCanCreatePackScaffold(targetRoot, repoRoot, { allowInToolRepo: true })
    ).resolves.toBeUndefined();
  });

  test("keeps plain directories unaffected", async () => {
    const repoRoot = await makeFakeToolRepo();
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-pack-guard-plain-"));
    tempRoots.push(plain);
    await expect(
      assertCanCreatePackScaffold(plain, repoRoot)
    ).resolves.toBeUndefined();
    await expect(
      assertCanCreatePackScaffold(plain, repoRoot, { allowInToolRepo: true })
    ).resolves.toBeUndefined();
  });
});
