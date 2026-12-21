import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { SUPPORTED_PLATFORMS, SUPPORTED_PROMPT_LINT_RULES } from "../src/lib/constants.js";
import { assembleContentTree, renderSceneGroupTable } from "../src/lib/content-assemble.js";
import {
  buildContentTree,
  parseSingleFileShot,
  parseStoryboardDocument,
  renderAutoBlock,
  renderManualBlock,
  resolveShotSummaryFileName,
  storyboardIdFromFileName
} from "../src/lib/content-tree.js";
import { checkProjectFreshness } from "../src/lib/doctor.js";
import { createProject } from "../src/lib/init.js";
import { writeState } from "../src/lib/libtv/project-binding.js";
import { buildMcpContext, createMcpPathSanitizer, redactLocalPathsForMcp } from "../src/lib/mcp/context.js";
import { buildMcpTools } from "../src/lib/mcp/tools.js";
import { mediaOutputDirectory, mediaRecordPath, renderMediaRecord, type MediaRecord } from "../src/lib/media-records.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import { hashContent, projectionManifestPath, renderProjectionManifest } from "../src/lib/obsidian/manifest.js";
import { planMediaReviewAssets } from "../src/lib/obsidian/media-viewer.js";
import { scanProjectForObsidian } from "../src/lib/obsidian/scan.js";
import { agentHandoffPath } from "../src/lib/obsidian/routes.js";
import type { ObsidianProjectionManifest } from "../src/lib/obsidian/types.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import {
  acceptReviewFiles,
  extractShotIdFromTrackedRelPath,
  initOrReadReviewBaseline,
  pushReviewBatch,
  readBaselineSnapshotText,
  revertReviewFiles
} from "../src/lib/review-queue.js";
import { parseSettingDocument } from "../src/lib/setting-models.js";
import { buildShotGraph } from "../src/lib/shot-graph.js";
import { syncProject } from "../src/lib/sync.js";
import { stringifyYaml } from "../src/lib/yaml.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createVerifiedContentProject(
  options: { singleFileShot?: boolean; projectName?: string; ide?: "codex" | "cursor"; pack?: string } = {}
): Promise<string> {
  const root = await makeTempDir("avw-r5-proj-");
  const projectName = options.projectName ?? "r5-demo";
  const projectRoot = await createProject({
    targetRoot: root,
    projectName,
    pack: options.pack ?? "official-ai-video",
    ide: options.ide ?? "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  if (options.singleFileShot) {
    const configPath = path.join(projectRoot, "project.config.yaml");
    const { config } = await readProjectConfig(projectRoot);
    if (!config) {
      throw new Error("Expected initialized project config");
    }
    config.workflow.single_file_shot = true;
    await fs.writeFile(configPath, stringifyYaml(config), "utf8");
  }
  await syncProject({ repoRoot, projectRoot, ide: options.ide ?? "codex", pack: "official-ai-video" });
  return projectRoot;
}

async function seedStandardShot(projectRoot: string, shotNum = "001"): Promise<void> {
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  const shotDir = path.join(groupDir, `镜头-${shotNum}`);
  await fs.ensureDir(shotDir);
  await fs.writeFile(
    path.join(sceneDir, "00_场总览.md"),
    "# 场-001 场总览\n\n## 这一场讲什么\n\n测试场。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(groupDir, "00_镜头组总览.md"),
    "# 镜头组-001 镜头组总览\n\n## 这一组讲什么\n\n测试组说明正文。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, `00_镜头-${shotNum}.md`),
    [
      `# 镜头 ${shotNum}：测试镜头`,
      "",
      "- 观看顺序：1",
      "- 目标时长：10秒",
      "",
      "## 一、分镜速览",
      "",
      renderAutoBlock("分镜速览", "（待刷新）"),
      "",
      "## 二、图片提示词",
      "",
      renderAutoBlock("图片提示词", "（待刷新）"),
      "",
      "## 三、完整视频提示词",
      "",
      renderManualBlock("视频提示词前段", "静谧清晨，雾气轻绕。"),
      "",
      renderAutoBlock("镜头段拼装", "（待拼装）"),
      "",
      renderManualBlock("视频提示词后段", "写实电影画风，无配乐、无字幕。"),
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      `# 分镜-01：镜头 ${shotNum} 开场`,
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景，平视。",
      "- **画面与动作**：风吹过屋檐。",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 01",
      "- 对应分镜：分镜 1",
      "- 关键时刻：风起。",
      "",
      "```text",
      "清晨雾气中的木质屋檐，中景，柔和侧光。",
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景，雾气在屋檐间缓慢流动。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );
  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
}

describe("R5 Track C — P0 路径安全与 P1/P2 回归", () => {
  test("P0-1: isInsidePath 与 manifest vaultPath 校验拦截越界、兄弟前缀与目录/符号链接", async () => {
    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    const sandbox = await makeTempDir("avw-r5-obsidian-p01-");
    const outRoot = path.join(sandbox, "vault");
    const siblingRoot = path.join(sandbox, "vault-evil");
    await fs.ensureDir(siblingRoot);
    const siblingFile = path.join(siblingRoot, "keep.md");
    const parentEscapeFile = path.join(sandbox, "escape.md");
    await fs.writeFile(siblingFile, "do not touch sibling", "utf8");
    await fs.writeFile(parentEscapeFile, "do not touch parent", "utf8");

    await exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: true });

    const orphanDir = path.join(outRoot, "orphan-dir");
    await fs.ensureDir(orphanDir);
    await fs.writeFile(path.join(orphanDir, "inside.txt"), "keep dir", "utf8");

    const junctionLink = path.join(outRoot, "orphan-link");
    await fs.symlink(siblingRoot, junctionLink, "junction");

    // 组内符号链接目录重定向：试图把 `redir-dir/note.md` 当作孤儿文件删除，必须被跳过，真实笔记完好
    const protectedNote = path.join(outRoot, "04_个人笔记", "note.md");
    await fs.ensureDir(path.dirname(protectedNote));
    await fs.writeFile(protectedNote, "# 真实个人笔记\n", "utf8");
    const intraVaultLink = path.join(outRoot, "redir-dir");
    await fs.symlink(path.join(outRoot, "04_个人笔记"), intraVaultLink, "junction");

    const manifestPath = path.join(outRoot, projectionManifestPath);
    const manifest = (await fs.readJson(manifestPath)) as ObsidianProjectionManifest;
    const unsafePaths = [
      "../escape.md",
      "../vault-evil/keep.md",
      "..\\escape.md",
      "/etc/passwd",
      "C:/escape.md",
      "dir/./file.md",
      "bad\0name.md",
      "orphan-dir",
      "orphan-link",
      "redir-dir/note.md"
    ];
    for (const vaultPath of unsafePaths) {
      manifest.files.push({
        vaultPath,
        contentHash: hashContent("stale"),
        sourcePath: "01_概念策划/故事内核.md"
      });
    }
    await fs.writeFile(manifestPath, renderProjectionManifest(manifest), "utf8");

    const result = await exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: true });

    expect(await fs.pathExists(parentEscapeFile)).toBe(true);
    expect(await fs.pathExists(siblingFile)).toBe(true);
    expect(await fs.pathExists(path.join(orphanDir, "inside.txt"))).toBe(true);
    expect(await fs.pathExists(junctionLink)).toBe(true);
    expect(await fs.readFile(protectedNote, "utf8")).toBe("# 真实个人笔记\n");
    for (const skippedPath of [
      "../escape.md",
      "../vault-evil/keep.md",
      "orphan-dir",
      "orphan-link",
      "redir-dir/note.md"
    ]) {
      expect(result.operations.find((op) => op.vaultPath === skippedPath)?.status).not.toBe("orphaned-generated");
    }
    const nextManifest = (await fs.readJson(manifestPath)) as ObsidianProjectionManifest;
    for (const forbidden of [
      "../escape.md",
      "../vault-evil/keep.md",
      "..\\escape.md",
      "/etc/passwd",
      "C:/escape.md",
      "dir/./file.md",
      "bad\0name.md",
      "orphan-dir",
      "orphan-link",
      "redir-dir/note.md"
    ]) {
      expect(nextManifest.files.some((entry) => entry.vaultPath === forbidden)).toBe(false);
    }
  });

  test("P0-2: mediaAssetVaultPath 净化文件名，copyMediaReviewAssets 拒绝越界符号链接目录", async () => {
    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    const record: MediaRecord = {
      identity: { category: "character", objectId: "chr-001", purpose: "triview" },
      displayName: "测试角色",
      source: "imported",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "../../evil\\nested\u0007pic.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true
        },
        {
          version: 1,
          candidate: 2,
          fileName: "..",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        },
        {
          version: 1,
          candidate: 3,
          fileName: ".",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        },
        {
          version: 1,
          candidate: 4,
          fileName: "a/pic.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        },
        {
          version: 1,
          candidate: 5,
          fileName: "b/pic.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        },
        {
          version: 1,
          candidate: 6,
          fileName: "CON.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        },
        {
          version: 1,
          candidate: 7,
          fileName: "bad:name?.png...",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        }
      ]
    };
    const recordAbs = path.join(projectRoot, mediaRecordPath(record.identity));
    await fs.ensureDir(path.dirname(recordAbs));
    await fs.writeFile(recordAbs, renderMediaRecord(record), "utf8");

    const assets = await planMediaReviewAssets(projectRoot);
    expect(assets).toHaveLength(7);
    expect(new Set(assets.map((asset) => asset.vaultPath)).size).toBe(7);
    for (const asset of assets) {
      expect(asset.vaultPath.startsWith("05_素材审阅/_素材/")).toBe(true);
      expect(asset.vaultPath).not.toContain("..");
      expect(asset.vaultPath).not.toContain("\\");
      expect(asset.vaultPath).not.toContain("\u0007");
      const leaf = path.posix.basename(asset.vaultPath);
      expect(leaf).not.toMatch(/[<>:"|?*]/u);
      expect(leaf).not.toMatch(/[. ]$/u);
      expect(leaf).not.toMatch(/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu);
    }
    expect(assets.filter((asset) => /\/asset-[0-9a-f]{8}$/u.test(asset.vaultPath))).toHaveLength(2);
    expect(assets.some((asset) => /\/_CON-[0-9a-f]{8}\.png$/u.test(asset.vaultPath))).toBe(true);
    expect(assets.some((asset) => /\/pic-[0-9a-f]{8}\.png$/u.test(asset.vaultPath))).toBe(true);
    expect(assets.some((asset) => /\/badname-[0-9a-f]{8}\.png$/u.test(asset.vaultPath))).toBe(true);

    // 创建一个真实可复制素材，并把 vault 的 05_素材审阅/_素材 指到外部目录
    const realMediaRel = path.posix.join(mediaOutputDirectory(record.identity), "chr-001_v1_c1.png");
    const realMediaAbs = path.join(projectRoot, ...realMediaRel.split("/"));
    await fs.ensureDir(path.dirname(realMediaAbs));
    await fs.writeFile(realMediaAbs, Buffer.from("fake-png-bytes"));
    record.candidates = [
      {
        version: 1,
        candidate: 1,
        fileName: "chr-001_v1_c1.png",
        relativePath: realMediaRel,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "unreviewed",
        selected: true
      }
    ];
    await fs.writeFile(recordAbs, renderMediaRecord(record), "utf8");

    const sandbox = await makeTempDir("avw-r5-media-link-");
    const outRoot = path.join(sandbox, "vault");
    const outsideDir = path.join(sandbox, "outside");
    await fs.ensureDir(path.join(outRoot, "05_素材审阅"));
    await fs.ensureDir(outsideDir);
    await fs.symlink(outsideDir, path.join(outRoot, "05_素材审阅", "_素材"), "junction");

    await expect(
      exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: true })
    ).rejects.toThrow(/symlink/i);
    expect(await fs.readdir(outsideDir)).toEqual([]);
  });

  test("P1-1: 大写 .MD 个人笔记在 force 重建及中途失败时均能恢复", async () => {
    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    const record: MediaRecord = {
      identity: { category: "character", objectId: "chr-001", purpose: "triview" },
      displayName: "测试角色",
      source: "imported",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "chr-001_v1_c1.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: true
        }
      ]
    };
    const recordAbs = path.join(projectRoot, mediaRecordPath(record.identity));
    await fs.ensureDir(path.dirname(recordAbs));
    await fs.writeFile(recordAbs, renderMediaRecord(record), "utf8");
    const realMediaAbs = path.join(projectRoot, mediaOutputDirectory(record.identity), "chr-001_v1_c1.png");
    await fs.ensureDir(path.dirname(realMediaAbs));
    await fs.writeFile(realMediaAbs, Buffer.from("fake-png"));

    const outRoot = await makeTempDir("avw-r5-force-restore-");
    await exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: true });
    const notePath = path.join(outRoot, "04_个人笔记", "KEEP.MD");
    await fs.ensureDir(path.dirname(notePath));
    await fs.writeFile(notePath, "# 我的大写扩展名笔记\n", "utf8");

    // 正常 force 重建保留 .MD
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });
    expect(await fs.readFile(notePath, "utf8")).toBe("# 我的大写扩展名笔记\n");

    // force 删除 outRoot 后若中途复制失败，finally 仍恢复个人笔记
    const copySpy = vi.spyOn(fs, "copy").mockRejectedValueOnce(new Error("simulated copy error"));
    await expect(
      exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true })
    ).rejects.toThrow("simulated copy error");
    copySpy.mockRestore();
    expect(await fs.readFile(notePath, "utf8")).toBe("# 我的大写扩展名笔记\n");
  });

  test("P1-2: linux 平台下 lookupCaseInsensitive 不做大小写折叠", async () => {
    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    await initOrReadReviewBaseline(projectRoot);
    const formalRel = "01_概念策划/故事内核.md";
    const formalAbs = path.join(projectRoot, formalRel);
    await fs.writeFile(formalAbs, "# 故事内核\n\n改动内容。\n", "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "测试大小写",
      summary: "验证平台门控"
    });

    const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      await expect(
        revertReviewFiles(projectRoot, {
          batchId: pushed.batch.batchId,
          relPaths: ["01_概念策划/故事内核.MD"]
        })
      ).rejects.toMatchObject({ code: "review-file-not-in-batch" });
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, "platform", originalDescriptor);
      }
    }
  });

  test("P1-3 & P1-4: 单文件连字符分镜标题与代码围栏内的标题不切分小节", () => {
    const parsedSingle = parseSingleFileShot(
      "内容/场-001/镜头组-001/镜头-001.md",
      [
        "# 镜头 001：连字符测试",
        "",
        "## 分镜-01",
        "- **景别与视角**：近景。",
        "",
        "## 分镜-02：带标题",
        "- **景别与视角**：中景。"
      ].join("\n")
    );
    expect(parsedSingle.storyboards.map((sb) => sb.document.storyboardNumber)).toEqual([1, 2]);

    const parsedSb = parseStoryboardDocument(
      "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
      [
        "# 分镜-01：围栏测试",
        "",
        "## 一、本段正文（画面与动作）",
        "- **景别与视角**：中景。",
        "",
        "````markdown",
        "```",
        "## 二、假标题",
        "```",
        "~~~~",
        "### 三、假子标题",
        "````",
        "- **画面与动作**：仍在第一节正文。"
      ].join("\n")
    );
    expect(parsedSb.bodySection).toContain("仍在第一节正文");
    expect(parsedSb.bodySection).toContain("## 二、假标题");
    expect(parsedSb.videoPromptSegment).toBeNull();
  });

  test("P1-5, P1-6, P1-7, P1-9, P1-11: 内容树镜头组总览、平铺单文件镜头、verify 检查、shot-007a 顺序与 shot-graph 组描述", async () => {
    const projectRoot = await createVerifiedContentProject({ singleFileShot: true });
    await seedStandardShot(projectRoot, "001");
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.writeFile(
      path.join(groupDir, "镜头-007a.md"),
      [
        "# 镜头 007a：平铺插镜",
        "",
        "## 分镜-01",
        "- **景别与视角**：特写。",
        "",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：特写停留。",
        "",
        "```text",
        "特写镜头画面。",
        "```",
        "",
        "视频提示词片段：",
        "",
        "```text",
        "镜头1：特写，缓慢推进。",
        "```",
        "",
        renderManualBlock("视频提示词后段", "写实电影画风，无配乐、无字幕。"),
        ""
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    // P1-11
    const graph = await buildShotGraph(projectRoot);
    const group = graph.groups.find((g) => g.id === "group-001");
    expect(group?.description?.content).toContain("测试组说明正文");

    // P1-6 scan
    const scanned = await scanProjectForObsidian(projectRoot);
    const flatShotFile = scanned.find(
      (file) => file.sourcePath.startsWith("03_分镜与镜头/") && file.sourcePath.endsWith("/镜头-007a.md")
    );
    expect(flatShotFile?.sourceKind).toBe("storyboard");
    expect(flatShotFile?.shotId).toBe("shot-007a");
    expect(flatShotFile?.keyframeIds).toEqual(["keyframe-01"]);

    // Export Obsidian vault
    const outRoot = await makeTempDir("avw-r5-obs-suite-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });

    // P1-5: 镜头组页使用 00_镜头组总览.md 而非 分镜-01.md
    const groupHub = await fs.readFile(path.join(outRoot, "02_按镜头联查", "镜头组", "group-001.md"), "utf8");
    expect(groupHub).toContain("00_镜头组总览.md");
    expect(groupHub).not.toContain("分镜-01]]");

    // P1-6 canvas: 平铺镜头声明了关键帧，画布不再误判为「无独立关键帧」
    const canvas7a = await fs.readFile(path.join(outRoot, "02_按镜头联查", "逐镜头审阅画布", "shot-007a.canvas"), "utf8");
    expect(canvas7a).not.toContain("无独立关键帧");

    // P1-9: shot-007a frontmatter 保留 镜头顺序: 7
    const flatNote = await fs.readFile(
      path.join(outRoot, "01_阶段审核", "03_分镜与镜头", "场-001", "镜头组-001", "镜头-007a.md"),
      "utf8"
    );
    expect(flatNote).toMatch(/镜头顺序:\s*7\b/u);

    // P2-5: 投影清单.json 写完后不残留临时文件
    const vaultRootEntries = await fs.readdir(outRoot);
    expect(vaultRootEntries.some((name) => name.includes("投影清单.json") && name.endsWith(".tmp"))).toBe(false);

    // P1-7: 移除 智能体交接.md 的「分镜脚本源文件」后，内容树项目 verifyObsidianVault 必须报错
    const handoffPath = path.join(outRoot, ...agentHandoffPath.split("/"));
    const handoffContent = await fs.readFile(handoffPath, "utf8");
    await fs.writeFile(handoffPath, handoffContent.replaceAll("分镜脚本源文件", "已移除标记"), "utf8");
    const verification = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(verification.ok).toBe(false);
    expect(verification.issues.some((issue) => issue.code === "invalid-obsidian-agent-handoff")).toBe(true);
  });

  test("P1-8: MCP 脱敏 generationError 与 run_project_verify 输出中的本机路径", async () => {
    const winSamplePath = ["C:", "Users", "demo", "a.png"].join("\\");
    const winSpacePath = ["C:", "Users", "Alice Smith", "project", "ref.png"].join("\\");
    const posixSamplePath = ["", "tmp", "secret", "b.md"].join("/");
    const posixSpacePath = ["", "Users", "Alice Smith", "work", "out.mp4"].join("/");
    const uncSpacePath = "\\\\" + ["fileserver", "My Share", "secret.txt"].join("\\");
    const fileUriSample = "file:" + "//" + ["", "opt", "x", "y"].join("/");
    expect(redactLocalPathsForMcp(`ENOENT ${winSamplePath} and ${posixSamplePath} and ${fileUriSample}`)).toBe(
      "ENOENT <redacted-local-path> and <redacted-local-path> and <redacted-local-path>"
    );
    expect(redactLocalPathsForMcp(`Cannot read ${winSpacePath} or ${posixSpacePath}`)).toBe(
      "Cannot read <redacted-local-path> or <redacted-local-path>"
    );
    expect(redactLocalPathsForMcp(`Denied ${uncSpacePath} in step 4`)).toBe(
      "Denied <redacted-local-path> in step 4"
    );
    expect(redactLocalPathsForMcp("see https://example.com/a/b/c for details")).toBe(
      "see https://example.com/a/b/c for details"
    );
    expect(redactLocalPathsForMcp("see http://[::1]/a/b/c for details")).toBe(
      "see http://[::1]/a/b/c for details"
    );

    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "proj-test",
      updatedAt: "2026-01-01T00:00:00.000Z",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          nodeId: "node-kf-1",
          prompt: "test prompt",
          sourcePath: "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
          referenceTokens: [],
          status: "failed",
          generationError: `Cannot read ${["C:", "Users", "demo", "ref.png"].join("\\")} or ${["", "Users", "demo", "ref.png"].join("/")}`
        }
      ],
      videos: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          nodeId: "node-vid-1",
          prompt: "test video prompt",
          sourcePath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          referenceTokens: [],
          keyframePaths: [],
          status: "failed",
          generationError: "Failed at /tmp/work/out.mp4"
        }
      ]
    });

    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    expect(context.libtv.keyframes[0]?.generationError).toBe("Cannot read <redacted-local-path> or <redacted-local-path>");
    expect(context.libtv.videos[0]?.generationError).toBe("Failed at <redacted-local-path>");

    // 含空格的 projectRoot 触发 verifyProject 返回 issue，检查 run_project_verify 脱敏且相对化路径
    const badParent = await makeTempDir("avw-r5-mcp-bad-");
    const badRoot = path.join(badParent, "My Test Project");
    await fs.ensureDir(badRoot);
    const tools = buildMcpTools({ projectRoot: badRoot, pack: "official-ai-video", ide: "codex" });
    const verifyTool = tools.find((tool) => tool.name === "run_project_verify");
    expect(verifyTool).toBeDefined();
    const verifyResult = (await verifyTool!.handler()) as { ok: boolean; issues: Array<{ path?: string; message: string }> };
    expect(verifyResult.ok).toBe(false);
    expect(verifyResult.issues.length).toBeGreaterThan(0);
    for (const issue of verifyResult.issues) {
      if (issue.path) {
        expect(issue.path).not.toContain(badRoot);
      }
      expect(issue.message).not.toContain(badRoot);
    }

    // D5: createMcpPathSanitizer preserves Chinese relative paths, prevents brother-prefix leak, and clones cleanly
    const sanitizer = createMcpPathSanitizer(badRoot);
    const cnRelPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    expect(redactLocalPathsForMcp(cnRelPath)).toBe(cnRelPath);
    expect(sanitizer.sanitizeText(cnRelPath)).toBe(cnRelPath);
    expect(sanitizer.sanitizePath(path.join(badRoot, ...cnRelPath.split("/")))).toBe(cnRelPath);
    expect(sanitizer.sanitizePath(badRoot)).toBe(".");
    const brotherPath = `${badRoot}-other${path.sep}secret.md`;
    const sanitizedBrother = sanitizer.sanitizeText(`Failed to read ${brotherPath}`);
    expect(sanitizedBrother).not.toContain(badParent);
    expect(sanitizedBrother).not.toContain(".-other");
    expect(sanitizedBrother).toContain("<redacted-local-path>");

    const originalPayload = {
      relPath: cnRelPath,
      nested: {
        inProj: path.join(badRoot, "project.config.yaml"),
        external: `ref ${winSamplePath} and ${posixSamplePath}`
      }
    };
    const sanitizedPayload = sanitizer.sanitizeUnknownDeep(originalPayload);
    expect(sanitizedPayload.relPath).toBe(cnRelPath);
    expect(sanitizedPayload.nested.inProj).toBe("project.config.yaml");
    expect(sanitizedPayload.nested.external).toBe("ref <redacted-local-path> and <redacted-local-path>");
    // Original object is never mutated
    expect(originalPayload.nested.inProj).toBe(path.join(badRoot, "project.config.yaml"));

    // P1-1: spaced projectRoot wrapped in backticks, Chinese quotes, fullwidth colon/comma leaves zero leaked fragments
    const backtickSanitized = sanitizer.sanitizeText(`请检查 \`${badRoot}\` 目录`);
    expect(backtickSanitized).toBe("请检查 `.` 目录");
    expect(backtickSanitized).not.toContain("Project");

    const cnCornerSanitized = sanitizer.sanitizeText(`项目路径「${badRoot}」与『${badRoot}』和《${badRoot}》`);
    expect(cnCornerSanitized).toBe("项目路径「.」与『.』和《.》");
    expect(cnCornerSanitized).not.toContain("Project");

    const cnQuoteColonSanitized = sanitizer.sanitizeText(`${badRoot}：无效，以及“${badRoot}”、‘${badRoot}’`);
    expect(cnQuoteColonSanitized).toBe(".：无效，以及“.”、‘.’");
    expect(cnQuoteColonSanitized).not.toContain("Project");

    // P1-1: Markdown closing paren/bracket preserved outside <redacted-local-path>, paired parens inside path redacted intact
    const secretWinPath = ["C:", "Users", "secret", "ref.png"].join("\\");
    const progFilesWinPath = ["C:", "Program Files (x86)", "Tool", "app.exe"].join("\\");
    expect(redactLocalPathsForMcp(`[图](${secretWinPath})`)).toBe("[图](<redacted-local-path>)");
    expect(redactLocalPathsForMcp(`\`${secretWinPath}\` 与 「${secretWinPath}」 和 ${secretWinPath}：无效`)).toBe(
      "`<redacted-local-path>` 与 「<redacted-local-path>」 和 <redacted-local-path>：无效"
    );
    expect(redactLocalPathsForMcp(`可执行文件 ${progFilesWinPath} 不可访问`)).toBe(
      "可执行文件 <redacted-local-path> 不可访问"
    );
    expect(redactLocalPathsForMcp(`[工具](${progFilesWinPath})`)).toBe("[工具](<redacted-local-path>)");
    expect(redactLocalPathsForMcp(`「${cnRelPath}」`)).toBe(`「${cnRelPath}」`);
    expect(sanitizer.sanitizeText(`\`${cnRelPath}\``)).toBe(`\`${cnRelPath}\``);

    // P2-2: non-Markdown files inside shot directories do not trigger shotId extraction
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/镜头组-001/镜头-001/preview.png")).toBeUndefined();
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")).toBe("shot-001");
  });

  test("P1-10: buildContentTree 与 renderSceneGroupTable 对混合目录/平铺镜头按 shotSortKey 排序", async () => {
    const projectRoot = await createVerifiedContentProject({ singleFileShot: true });
    await seedStandardShot(projectRoot, "010");
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.writeFile(path.join(groupDir, "镜头-002.md"), "# 镜头 002：二号\n\n## 分镜-01\n- **景别与视角**：远景。\n", "utf8");
    await fs.writeFile(path.join(groupDir, "镜头-007a.md"), "# 镜头 007a：插镜\n\n## 分镜-01\n- **景别与视角**：特写。\n", "utf8");

    const tree = await buildContentTree(projectRoot);
    expect(tree.groups[0]?.shots.map((shot) => shot.shotId)).toEqual(["shot-002", "shot-007a", "shot-010"]);
    expect(tree.shots.map((shot) => shot.shotId)).toEqual(["shot-002", "shot-007a", "shot-010"]);

    const table = renderSceneGroupTable(tree.scenes[0]!, tree);
    const idx002 = table.indexOf("二号");
    const idx007a = table.indexOf("插镜");
    const idx010 = table.indexOf("测试镜头");
    expect(idx002).toBeGreaterThan(-1);
    expect(idx002).toBeLessThan(idx007a);
    expect(idx007a).toBeLessThan(idx010);
  });

  test("P2-2: schemas/project-config.schema.json 与 project-config.ts 对齐", async () => {
    const schema = (await fs.readJson(path.join(repoRoot, "schemas", "project-config.schema.json"))) as {
      required: string[];
      properties: {
        projectName?: { type: string; minLength: number; maxLength: number };
        platforms: {
          properties: {
            image: { properties: { default: { enum: string[] }; model: { minLength: number } } };
            video: { properties: { default: { enum: string[] }; model: { minLength: number } } };
          };
        };
        lint: {
          properties: {
            rules: { additionalProperties: boolean; properties: Record<string, unknown> };
          };
        };
        libtv: {
          properties: {
            targets: { propertyNames?: { pattern: string } };
          };
        };
      };
    };
    expect(schema.required).toEqual(["formatVersion", "pack", "ide", "platforms", "workflow", "content"]);
    expect(schema.properties.projectName).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(schema.properties.platforms.properties.image.properties.default.enum).toEqual([...SUPPORTED_PLATFORMS]);
    expect(schema.properties.platforms.properties.video.properties.default.enum).toEqual([...SUPPORTED_PLATFORMS]);
    expect(schema.properties.platforms.properties.image.properties.model.minLength).toBe(1);
    expect(schema.properties.platforms.properties.video.properties.model.minLength).toBe(1);
    expect(schema.properties.lint.properties.rules.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties.lint.properties.rules.properties).sort()).toEqual(
      [...SUPPORTED_PROMPT_LINT_RULES].sort()
    );
    expect(schema.properties.libtv.properties.targets.propertyNames?.pattern).toBe("^[A-Za-z][A-Za-z0-9:_-]{0,80}$");
  });

  test("P2-3: 设定解析、提示词检查、关键帧扫描与 Obsidian 验证正确处理围栏与 BOM/EOF frontmatter", async () => {
    const settingResult = parseSettingDocument(
      [
        "# 角色设定",
        "",
        "## 阿林",
        "- ID：chr-000000000000000000000001",
        "- 外观：灰外套",
        "```markdown",
        "## 假角色",
        "- ID：chr-111111111111111111111111",
        "### 状态：假状态",
        "- ID：sta-111111111111111111111111",
        "```",
        "### 状态：雨天状态",
        "- ID：sta-000000000000000000000002"
      ].join("\n"),
      "02_世界设定/01_角色设定.md"
    );
    expect(settingResult.items.map((item) => item.id)).toEqual(["chr-000000000000000000000001"]);
    expect(settingResult.items[0]?.children.map((child) => child.id)).toEqual(["sta-000000000000000000000002"]);

    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const originalSbContent = await fs.readFile(sbPath, "utf8");
    await fs.writeFile(
      sbPath,
      [
        "# 分镜-01：围栏关键帧",
        "",
        "```markdown",
        "#### 关键帧 09",
        "```",
        "",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：特写停留。",
        "",
        "```text",
        "真实关键帧内容。",
        "```"
      ].join("\n"),
      "utf8"
    );
    const scanned = await scanProjectForObsidian(projectRoot);
    expect(scanned.find((file) => file.sourcePath.endsWith("/分镜-01.md"))?.keyframeIds).toEqual(["keyframe-01"]);
    await fs.writeFile(sbPath, originalSbContent, "utf8");

    // prompt-linter 忽略围栏内标题
    const step4Path = path.join(projectRoot, "04_关键帧生成", "镜头组-001", "镜头-001-关键帧-01.md");
    await fs.ensureDir(path.dirname(step4Path));
    await fs.writeFile(
      step4Path,
      [
        "# 镜头 001",
        "```markdown",
        "## 可复制提示词",
        "朝东走。",
        "```",
        "## 可复制提示词",
        "```text",
        "平静湖面，柔和光线。",
        "```"
      ].join("\n"),
      "utf8"
    );
    const { config } = await readProjectConfig(projectRoot);
    const lintResult = await lintProjectPrompts({ projectRoot, config, step: 4 });
    expect(lintResult.warnings.some((w) => w.code === "prompt-compass-word" && w.path?.includes("镜头-001-关键帧-01"))).toBe(false);
    await fs.remove(step4Path);

    // obsidian verify: BOM + EOF --- frontmatter 真正被解析 + 嵌套围栏标题被忽略
    const outRoot = await makeTempDir("avw-r5-verify-bom-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true });
    const bomNoteRel = "04_个人笔记/bom-eof.md";
    const bomNoteContent = "\uFEFF---\n投影生成: 是\n源文件路径: 01_概念策划/不存在的源文件.md\n---";
    await fs.writeFile(path.join(outRoot, bomNoteRel), bomNoteContent, "utf8");
    const fencedTargetRel = "04_个人笔记/fenced-heading.md";
    await fs.writeFile(
      path.join(outRoot, fencedTargetRel),
      "````md\n## 假锚点\n````\n\n## 真锚点\n",
      "utf8"
    );
    const linkNoteRel = "04_个人笔记/link-check.md";
    await fs.writeFile(path.join(outRoot, linkNoteRel), "[[04_个人笔记/fenced-heading#假锚点]]\n", "utf8");
    const verified = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(
      verified.issues.some((issue) => issue.code === "broken-obsidian-source-path" && issue.path === bomNoteRel)
    ).toBe(true);
    expect(
      verified.issues.some((issue) => issue.code === "broken-obsidian-markdown-anchor" && issue.path === linkNoteRel)
    ).toBe(true);
  });

  test("P2-4: 审核基线拒收数组 files、拒收越界符号链接快照；doctor 拦截越界符号链接；verify 容错目录", async () => {
    const projectRoot = await createVerifiedContentProject();
    await seedStandardShot(projectRoot, "001");
    await initOrReadReviewBaseline(projectRoot);

    const manifestPath = path.join(projectRoot, ".avw", "review-baseline", "manifest.json");
    const originalManifest = await fs.readFile(manifestPath, "utf8");
    await fs.writeFile(manifestPath, JSON.stringify({ version: 1, files: [] }), "utf8");
    await expect(initOrReadReviewBaseline(projectRoot)).rejects.toThrow(/manifest\.json/);
    await fs.writeFile(manifestPath, originalManifest, "utf8");

    // 符号链接目录取代基线快照子树
    const outsideDir = await makeTempDir("avw-r5-baseline-outside-");
    await fs.writeFile(path.join(outsideDir, "故事内核.md"), "secret-outside", "utf8");
    const baselineConceptDir = path.join(projectRoot, ".avw", "review-baseline", "files", "01_概念策划");
    await fs.remove(baselineConceptDir);
    await fs.symlink(outsideDir, baselineConceptDir, "junction");
    expect(await readBaselineSnapshotText(projectRoot, "01_概念策划/故事内核.md")).toBeNull();

    // 恢复正常目录后做 push -> 换成 junction -> revert 必须拒绝
    await fs.remove(baselineConceptDir);
    await initOrReadReviewBaseline(projectRoot, { force: true });
    await fs.writeFile(path.join(projectRoot, "01_概念策划", "故事内核.md"), "# 故事内核\n\n改过。\n", "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "测试快照越界",
      summary: "验证 symlink 拦截"
    });
    await fs.remove(baselineConceptDir);
    await fs.symlink(outsideDir, baselineConceptDir, "junction");
    await expect(
      revertReviewFiles(projectRoot, { batchId: pushed.batch.batchId, relPaths: ["01_概念策划/故事内核.md"] })
    ).rejects.toMatchObject({ code: "review-snapshot-missing" });
    await expect(
      acceptReviewFiles(projectRoot, { batchId: pushed.batch.batchId, relPaths: ["01_概念策划/故事内核.md"] })
    ).rejects.toMatchObject({ code: "review-snapshot-missing" });

    // doctor: manifest 指向项目内符号链接目录逃逸到外部
    const doctorProject = await createVerifiedContentProject();
    await seedStandardShot(doctorProject, "001");
    const doctorOutside = await makeTempDir("avw-r5-doctor-outside-");
    await fs.writeFile(path.join(doctorOutside, "leak.md"), "secret", "utf8");
    await fs.symlink(doctorOutside, path.join(doctorProject, "linked-outside"), "junction");
    const obsidianDir = path.join(doctorProject, "_views", "obsidian");
    await fs.ensureDir(obsidianDir);
    await fs.writeJson(path.join(obsidianDir, projectionManifestPath), {
      schemaVersion: 2,
      generator: "ai-video-workflow",
      projectName: "doctor-test",
      projectRoot: ".",
      files: [
        {
          vaultPath: "01_阶段审核/leak.md",
          contentHash: hashContent("x"),
          sourcePath: "linked-outside/leak.md",
          sourceContentHash: hashContent("secret")
        }
      ]
    });
    const freshness = await checkProjectFreshness(doctorProject, { thresholdSeconds: 0 });
    expect(freshness.staleItems.some((item) => item.upstreamPath === "linked-outside/leak.md")).toBe(true);

    // obsidian/verify: manifest 引用的是目录时不得崩溃（EISDIR）
    const outRoot = await makeTempDir("avw-r5-verify-dir-");
    await exportObsidianVault({ projectRoot: doctorProject, outRoot, force: true, includePluginRecipes: true });
    const verifyManifestPath = path.join(outRoot, projectionManifestPath);
    const verifyManifest = (await fs.readJson(verifyManifestPath)) as ObsidianProjectionManifest;
    const dirTargetRel = "04_个人笔记/a-dir";
    await fs.ensureDir(path.join(outRoot, dirTargetRel));
    verifyManifest.files.push({
      vaultPath: dirTargetRel,
      contentHash: hashContent("not-a-file")
    });
    await fs.writeFile(verifyManifestPath, renderProjectionManifest(verifyManifest), "utf8");
    const verifyResult = await verifyObsidianVault({ projectRoot: doctorProject, vaultRoot: outRoot });
    expect(verifyResult.ok).toBe(false);
    expect(
      verifyResult.issues.some((issue) => issue.code === "missing-obsidian-manifest-file" && issue.path === dirTargetRel)
    ).toBe(true);
  });

  test("P2-5: 分镜扩展名大小写、汇总文件名匹配、init 拒绝空白 pack 名与 cursor sync repoRoot", async () => {
    expect(storyboardIdFromFileName("分镜-01.MD")).toBe("storyboard-01");
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const resolved = resolveShotSummaryFileName("镜头-001", "shot-001", ["00_镜头-001.MD"]);
      expect(resolved.exists).toBe(true);
      expect(resolved.fileName).toBe("00_镜头-001.MD");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, "platform", originalDescriptor);
      }
    }

    const root = await makeTempDir("avw-r5-init-pack-");
    await expect(
      createProject({
        targetRoot: root,
        projectName: "bad-pack",
        pack: " official-ai-video ",
        ide: "cursor",
        imagePlatform: "openai",
        videoPlatform: "seedance"
      })
    ).rejects.toThrow(/whitespace/i);

    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "cursor-pack",
      pack: "official-ai-video",
      ide: "cursor",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const { config } = await readProjectConfig(projectRoot);
    expect(config?.pack).toBe("official-ai-video");
    expect(await fs.pathExists(path.join(projectRoot, ".cursor", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"))).toBe(true);
  });
});
