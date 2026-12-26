import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import { hashContent, projectionManifestPath, readProjectionManifest, renderProjectionManifest } from "../src/lib/obsidian/manifest.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";

import { createCachedTemplatePool } from "./helpers/cached-project-template.js";
import { disposeLegacyExampleRoots, legacyExampleRoot, officialExampleRoot } from "./legacy-example.js";
import type { ObsidianProjectionManifest } from "../src/lib/obsidian/types.js";

const tempRoots: string[] = [];
const vaultPool = createCachedTemplatePool("avw-obsidian-verify-tpl-");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

afterAll(async () => {
  await Promise.all([disposeLegacyExampleRoots(), vaultPool.disposeAll()]);
});

type CachedVaultVariant =
  | "official-external"
  | "official-in-project"
  | "official-ui"
  | "legacy-external"
  | "legacy-in-project";

/** 按变体缓存只读基准投影并深拷贝到隔离 outRoot，仅供破坏性/负向校验夹具使用。 */
async function cloneExportedVault(variant: CachedVaultVariant, outRoot: string): Promise<string> {
  return vaultPool.clone(variant, outRoot, async (scratchRoot) => {
    const baseOut = path.join(scratchRoot, "vault");
    if (variant === "official-external") {
      await exportObsidianVault({ projectRoot: officialExampleRoot(), outRoot: baseOut, force: true, includePluginRecipes: true });
    } else if (variant === "official-in-project") {
      await exportObsidianVault({ projectRoot: officialExampleRoot(), outRoot: baseOut, force: true, includePluginRecipes: true, inProjectView: true });
    } else if (variant === "official-ui") {
      await exportObsidianVault({ projectRoot: officialExampleRoot(), outRoot: baseOut, force: true, includePluginRecipes: true, includeObsidianUi: true });
    } else if (variant === "legacy-external") {
      await exportObsidianVault({ projectRoot: await legacyExampleRoot(), outRoot: baseOut, force: true, includePluginRecipes: true });
    } else {
      await exportObsidianVault({ projectRoot: await legacyExampleRoot(), outRoot: baseOut, force: true, includePluginRecipes: true, inProjectView: true });
    }
    return baseOut;
  });
}

async function refreshManifestEntryHash(outRoot: string, vaultPath: string): Promise<void> {
  const generatedPath = path.join(outRoot, ...vaultPath.split("/"));
  const nextContent = await fs.readFile(generatedPath, "utf8");
  const manifest = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
  await fs.writeFile(
    path.join(outRoot, projectionManifestPath),
    renderProjectionManifest({
      ...manifest,
      files: manifest.files.map((entry) => entry.vaultPath === vaultPath ? { ...entry, contentHash: hashContent(nextContent) } : entry)
    }),
    "utf8"
  );
}

describe("verifyObsidianVault", () => {
  test("fails when the source project is missing, a file, or incomplete", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-bad-source-"));
    tempRoots.push(root);
    const validProjectRoot = officialExampleRoot();
    const outRoot = path.join(root, "vault");
    await cloneExportedVault("official-external", outRoot);

    const missingResult = await verifyObsidianVault({ projectRoot: path.join(root, "missing"), vaultRoot: outRoot });
    expect(missingResult.ok).toBe(false);
    expect(missingResult.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing-project-root" })]));

    const fileProject = path.join(root, "project.md");
    await fs.writeFile(fileProject, "# Not a project\n", "utf8");
    const fileResult = await verifyObsidianVault({ projectRoot: fileProject, vaultRoot: outRoot });
    expect(fileResult.ok).toBe(false);
    expect(fileResult.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "project-root-not-directory" })]));

    const incompleteProject = path.join(root, "incomplete");
    await fs.ensureDir(incompleteProject);
    await fs.copy(path.join(validProjectRoot, "project.config.yaml"), path.join(incompleteProject, "project.config.yaml"));
    const incompleteResult = await verifyObsidianVault({ projectRoot: incompleteProject, vaultRoot: outRoot });
    expect(incompleteResult.ok).toBe(false);
    expect(incompleteResult.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-export-project" })]));
  });

  test("fails when the vault path is a file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-file-vault-"));
    tempRoots.push(root);
    const vaultRoot = path.join(root, "vault.md");
    await fs.writeFile(vaultRoot, "# Not a vault\n", "utf8");

    const result = await verifyObsidianVault({ projectRoot: officialExampleRoot(), vaultRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "obsidian-vault-not-directory" })]));
  });

  test("行内代码里的本地路径在观看层不再报绝对链接（与项目级同口径，K2）", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-k2-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "k2-project");
    await fs.copy(officialExampleRoot(), projectRoot);
    await fs.appendFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      `\n本地路径示例（行内代码）：\`${["C:", "Users", "demo", "notes.md"].join("\\")}\` 与 \`D:/refs/a.png\`。\n`,
      "utf8"
    );
    const outRoot = path.join(root, "vault");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(result.issues.filter((issue) => issue.code === "obsidian-absolute-link")).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("passes for exported official example", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-verify-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true, inProjectView: true });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(result.ok).toBe(true);
  });

  test("passes for a freshly seeded project without storyboard cards", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-seeded-"));
    tempRoots.push(root);
    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "seeded-script-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    const outRoot = path.join(root, "seeded-vault");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  test("passes for exported official example with optional Obsidian UI suggestions", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-verify-ui-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true, includeObsidianUi: true });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(result.ok).toBe(true);
  });

  test("fails when projection manifest is missing", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-missing-manifest-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-in-project", outRoot);
    await fs.remove(path.join(outRoot, projectionManifestPath));

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing-obsidian-manifest" })]));
  });

  test("fails when a generated file no longer matches the manifest hash", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-hash-mismatch-"));
    tempRoots.push(outRoot);
    const projectRoot = await legacyExampleRoot();
    await cloneExportedVault("legacy-in-project", outRoot);
    await fs.appendFile(path.join(outRoot, "01_阶段审核", "03_分镜与镜头", "镜头组-001", "镜头-001.md"), "\nManual generated-file edit.\n", "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "obsidian-manifest-hash-mismatch" })]));
  });

  test("fails when a generated Markdown link points to a missing vault file", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-broken-markdown-link-"));
    tempRoots.push(outRoot);
    const projectRoot = await legacyExampleRoot();
    await cloneExportedVault("legacy-external", outRoot);
    const vaultPath = "01_阶段审核/03_分镜与镜头/镜头组-001/镜头-001.md";
    const generatedPath = path.join(outRoot, ...vaultPath.split("/"));
    const nextContent = `${await fs.readFile(generatedPath, "utf8")}\n[断链](../../04_关键帧生成/missing.md)\n`;
    await fs.writeFile(generatedPath, nextContent, "utf8");
    const manifest = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
    await fs.writeFile(
      path.join(outRoot, projectionManifestPath),
      renderProjectionManifest({
        ...manifest,
        files: manifest.files.map((entry) => entry.vaultPath === vaultPath ? { ...entry, contentHash: hashContent(nextContent) } : entry)
      }),
      "utf8"
    );

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-obsidian-markdown-link",
          message: expect.stringContaining("01_阶段审核/04_关键帧生成/missing.md")
        })
      ])
    );
  });

  test("fails when a generated Markdown link points to a missing heading anchor", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-broken-heading-anchor-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const vaultPath = "02_按镜头联查/单镜头/shot-001.md";
    await fs.appendFile(path.join(outRoot, ...vaultPath.split("/")), "\n[[03_审阅工具/01_智能体交接.md#不存在段落|坏标题锚点]]\n", "utf8");
    await refreshManifestEntryHash(outRoot, vaultPath);

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-obsidian-markdown-anchor",
          message: expect.stringContaining("03_审阅工具/01_智能体交接.md#不存在段落")
        })
      ])
    );
  });

  test("fails when an embedded Base link points to a missing view anchor", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-broken-base-anchor-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const vaultPath = "00_开始审阅/00_项目首页.md";
    await fs.appendFile(path.join(outRoot, ...vaultPath.split("/")), "\n![[03_审阅工具/数据看板/镜头.base#不存在视图]]\n", "utf8");
    await refreshManifestEntryHash(outRoot, vaultPath);

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-obsidian-markdown-anchor",
          message: expect.stringContaining("03_审阅工具/数据看板/镜头.base#不存在视图")
        })
      ])
    );
  });

  test("fails when a Chinese generated note is missing source path", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-cn-source-"));
    tempRoots.push(outRoot);
    const projectRoot = await legacyExampleRoot();
    await cloneExportedVault("legacy-external", outRoot);
    const generatedPath = path.join(outRoot, "01_阶段审核", "03_分镜与镜头", "镜头组-001", "镜头-001.md");
    const content = await fs.readFile(generatedPath, "utf8");
    await fs.writeFile(generatedPath, content.replace(/^源文件路径: .*$/m, ""), "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing-obsidian-source-path" })]));
  });

  test("fails when source files changed after an in-project view export", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-stale-project-"));
    tempRoots.push(projectRoot);
    await fs.copy(await legacyExampleRoot(), projectRoot);
    const outRoot = path.join(projectRoot, "_views", "obsidian");
    await cloneExportedVault("legacy-in-project", outRoot);
    await fs.appendFile(path.join(projectRoot, "03_分镜与镜头", "镜头组-001", "镜头-001.md"), "\nSource changed after projection export.\n", "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "obsidian-view-stale",
          message: expect.stringContaining("03_分镜与镜头/镜头组-001/镜头-001.md")
        })
      ])
    );
  });

  test("accepts schema version 1 manifests without source content hashes", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-schema-v1-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const manifest = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
    const schemaV1Manifest: ObsidianProjectionManifest = {
      ...manifest,
      schemaVersion: 1,
      projectRoot: ".",
      projectRootRelativePath: undefined,
      viewMode: undefined,
      files: manifest.files.map(({ sourceContentHash: _sourceContentHash, ...entry }) => entry)
    };
    await fs.writeFile(path.join(outRoot, projectionManifestPath), renderProjectionManifest(schemaV1Manifest), "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(true);
  });

  test("fails when projection manifest contains a local absolute path", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-absolute-manifest-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const manifest = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
    await fs.writeFile(
      path.join(outRoot, projectionManifestPath),
      renderProjectionManifest({
        ...manifest,
        projectRoot: "G:\\private\\project"
      }),
      "utf8"
    );

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-manifest" })]));
  });

  test("fails when Review Map canvas is missing", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-missing-review-map-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    await fs.remove(path.join(outRoot, "03_审阅工具", "全局画布", "审阅地图.canvas"));

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-canvas-json" })]));
  });

  test("fails when a canvas file node escapes the vault with Windows separators", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-canvas-traversal-"));
    tempRoots.push(root);
    const outRoot = path.join(root, "vault");
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    await fs.writeFile(path.join(root, "outside.md"), "# Outside vault\n", "utf8");

    const reviewMapPath = path.join(outRoot, "03_审阅工具", "全局画布", "审阅地图.canvas");
    const reviewMap = (await fs.readJson(reviewMapPath)) as { nodes: Array<Record<string, unknown>> };
    reviewMap.nodes.push({
      id: "escape-node",
      type: "file",
      file: "..\\outside.md",
      x: 0,
      y: 0,
      width: 200,
      height: 120
    });
    await fs.writeJson(reviewMapPath, reviewMap, { spaces: 2 });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-canvas-json" })]));
  });

  test("fails when a canvas edge points to a missing node", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-canvas-edge-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);

    const reviewMapPath = path.join(outRoot, "03_审阅工具", "全局画布", "审阅地图.canvas");
    const reviewMap = (await fs.readJson(reviewMapPath)) as { edges: Array<Record<string, unknown>> };
    reviewMap.edges.push({
      id: "broken-edge",
      fromNode: "missing-node",
      toNode: "home",
      toEnd: "arrow"
    });
    await fs.writeJson(reviewMapPath, reviewMap, { spaces: 2 });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-obsidian-canvas-json",
          message: expect.stringContaining("broken-edge")
        })
      ])
    );
  });

  test("fails when a required Base view is missing", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-missing-base-view-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const workflowBase = path.join(outRoot, "03_审阅工具", "数据看板", "流程文件.base");
    const content = await fs.readFile(workflowBase, "utf8");
    await fs.writeFile(workflowBase, content.replace("审阅队列", "审阅队列已移除"), "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing-obsidian-base-view" })]));
  });

  test("fails when optional Obsidian UI suggestion JSON is invalid", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-invalid-ui-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-ui", outRoot);
    await fs.writeFile(path.join(outRoot, ".obsidian", "cranefilm-suggested", "bookmarks.json"), "{ invalid json", "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-ui-config" })]));
  });

  test("fails when optional Obsidian UI suggestions omit a required bookmark route", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-missing-ui-route-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-ui", outRoot);
    const bookmarksPath = path.join(outRoot, ".obsidian", "cranefilm-suggested", "bookmarks.json");
    const bookmarks = await fs.readJson(bookmarksPath) as { items: Array<{ path?: string }> };
    bookmarks.items = bookmarks.items.filter((item) => item.path !== "03_审阅工具/01_智能体交接.md");
    await fs.writeJson(bookmarksPath, bookmarks, { spaces: 2 });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-obsidian-ui-config",
          message: expect.stringContaining("03_审阅工具/01_智能体交接.md")
        })
      ])
    );
  });

  test("fails when optional Obsidian UI config points to a missing vault path", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-missing-ui-path-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-ui", outRoot);
    const bookmarksPath = path.join(outRoot, ".obsidian", "cranefilm-suggested", "bookmarks.json");
    const bookmarks = await fs.readJson(bookmarksPath) as { items: Array<Record<string, unknown>> };
    bookmarks.items.push({ type: "file", ctime: 0, path: "不存在.md", title: "坏路径" });
    await fs.writeJson(bookmarksPath, bookmarks, { spaces: 2 });

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-obsidian-ui-config",
          message: expect.stringContaining("不存在.md")
        })
      ])
    );
  });

  test("fails when optional Obsidian UI suggestion workspace JSON is invalid", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-invalid-ui-workspace-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-ui", outRoot);
    await fs.writeFile(path.join(outRoot, ".obsidian", "cranefilm-suggested", "workspace.json"), "{ invalid json", "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-ui-config" })]));
  });

  test("fails when a shot review page is missing an immersive review marker", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-shot-marker-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const shotReviewPath = path.join(outRoot, "02_按镜头联查", "单镜头", "shot-001.md");
    const content = await fs.readFile(shotReviewPath, "utf8");
    const nextContent = content.replace("## 5. 视频提示词", "## 5. 提示词桥接");
    await fs.writeFile(shotReviewPath, nextContent, "utf8");
    const manifest = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
    await fs.writeFile(
      path.join(outRoot, projectionManifestPath),
      renderProjectionManifest({
        ...manifest,
        files: manifest.files.map((entry) => entry.vaultPath === "02_按镜头联查/单镜头/shot-001.md" ? { ...entry, contentHash: hashContent(nextContent) } : entry)
      }),
      "utf8"
    );

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-shot-review" })]));
  });

  test("fails when a linked shot review canvas is missing", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-shot-canvas-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    await fs.remove(path.join(outRoot, "02_按镜头联查", "逐镜头审阅画布", "shot-001.canvas"));

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-shot-review" })]));
  });

  test("fails when the project agent handoff page is missing", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-agent-handoff-missing-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    await fs.remove(path.join(outRoot, "03_审阅工具", "01_智能体交接.md"));

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-agent-handoff" })]));
  });

  test("fails when a shot page is missing the agent handoff entry link", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-agent-shot-marker-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);
    const shotReviewPath = path.join(outRoot, "02_按镜头联查", "单镜头", "shot-001.md");
    const content = await fs.readFile(shotReviewPath, "utf8");
    await fs.writeFile(shotReviewPath, content.replaceAll("[[03_审阅工具/01_智能体交接.md#2. 单镜头交接|智能体交接]]", "[[03_审阅工具/01_智能体交接.md|智能体交接]]"), "utf8");

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid-obsidian-agent-handoff" })]));
  });

  test("parses CRLF frontmatter without reporting missing source path", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-crlf-"));
    tempRoots.push(outRoot);
    const projectRoot = await legacyExampleRoot();
    await cloneExportedVault("legacy-external", outRoot);
    const vaultPath = "01_阶段审核/03_分镜与镜头/镜头组-001/镜头-001.md";
    const filePath = path.join(outRoot, ...vaultPath.split("/"));
    const crlf = (await fs.readFile(filePath, "utf8")).replace(/\r?\n/g, "\r\n");
    await fs.writeFile(filePath, crlf, "utf8");
    await refreshManifestEntryHash(outRoot, vaultPath);

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(result.issues.filter((issue) => issue.code === "missing-obsidian-source-path")).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("CF1 #9: verifies anchors and outgoing links on uppercase .MD and .BASE vault files", async () => {
    const outRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-obsidian-upper-ext-"));
    tempRoots.push(outRoot);
    const projectRoot = officialExampleRoot();
    await cloneExportedVault("official-external", outRoot);

    await fs.outputFile(
      path.join(outRoot, "04_个人笔记", "TargetNote.MD"),
      "# TargetNote\n\n## ValidHeading\n\nSee [[04_个人笔记/MissingUpperTarget.MD]].\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(outRoot, "04_个人笔记", "Views.BASE"),
      "views:\n  - type: table\n    name: UpperView\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(outRoot, "04_个人笔记", "Caller.MD"),
      "# Caller\n\n[[04_个人笔记/TargetNote.MD#ValidHeading]]\n[[04_个人笔记/Views.BASE#UpperView]]\n[[04_个人笔记/Views.BASE#MissingView]]\n",
      "utf8"
    );

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    const linkIssues = result.issues.filter(
      (issue) => issue.code === "broken-obsidian-markdown-link" || issue.code === "broken-obsidian-markdown-anchor"
    );
    // TargetNote.MD outgoing broken link must be detected
    expect(linkIssues.some((issue) => issue.path === "04_个人笔记/TargetNote.MD" && issue.message.includes("MissingUpperTarget.MD"))).toBe(true);
    // Valid uppercase .MD heading and .BASE view anchors must NOT be reported broken
    expect(linkIssues.some((issue) => issue.message.includes("ValidHeading"))).toBe(false);
    expect(linkIssues.some((issue) => issue.message.includes("UpperView"))).toBe(false);
    // Missing .BASE view anchor on uppercase .BASE file MUST be reported broken
    expect(linkIssues.some((issue) => issue.path === "04_个人笔记/Caller.MD" && issue.message.includes("MissingView"))).toBe(true);
  });
});
