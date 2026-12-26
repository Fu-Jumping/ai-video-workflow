import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { writeState } from "../src/lib/libtv/project-binding.js";
import { createProject } from "../src/lib/init.js";
import { buildMcpLibtvContext, createMcpPathSanitizer, redactLocalPathsForMcp } from "../src/lib/mcp/context.js";
import {
  mediaOutputDirectory,
  mediaRecordPath,
  renderMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { defaultNotesIndexContent, renderDashboardFiles } from "../src/lib/obsidian/dashboard.js";
import { exportObsidianVault, removeOrphanedMediaAssets } from "../src/lib/obsidian/export.js";
import { projectionManifestPath, readProjectionManifest, renderProjectionManifest } from "../src/lib/obsidian/manifest.js";
import type { ObsidianProjectionManifest } from "../src/lib/obsidian/types.js";
import { mediaReviewDirectory, mediaReviewPagePath, notesIndexPath, projectHomePath } from "../src/lib/obsidian/routes.js";
import type { ObsidianSourceFile } from "../src/lib/obsidian/types.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";
import { syncProject } from "../src/lib/sync.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createSyncedProject(projectName = "f1e-demo"): Promise<string> {
  const root = await makeTempDir("cranefilm-f1e-proj-");
  const projectRoot = await createProject({
    targetRoot: root,
    projectName,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

async function tryCreateDirLink(target: string, linkPath: string): Promise<boolean> {
  await fs.ensureDir(path.dirname(linkPath));
  try {
    await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

async function tryCreateFileLink(target: string, linkPath: string): Promise<boolean> {
  await fs.ensureDir(path.dirname(linkPath));
  try {
    await fs.symlink(target, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

describe("F1e regression: Obsidian export, routes, verify, dashboard", () => {
  test("D14a-01: removeOrphanedMediaAssets and export refuse to delete through symlinked _素材 or 05_素材审阅", async () => {
    const projectRoot = await createSyncedProject();
    const externalDir = await makeTempDir("cranefilm-f1e-ext-media-");
    const sentinel = path.join(externalDir, "sentinel.png");
    await fs.writeFile(sentinel, "keep-me", "utf8");

    const vaultAssetsLink = await makeTempDir("cranefilm-f1e-vault-assets-");
    const assetsLinkPath = path.join(vaultAssetsLink, ...`${mediaReviewDirectory}/_素材`.split("/"));
    if (await tryCreateDirLink(externalDir, assetsLinkPath)) {
      await removeOrphanedMediaAssets(vaultAssetsLink, []);
      expect(await fs.pathExists(sentinel)).toBe(true);
      await exportObsidianVault({ projectRoot, outRoot: vaultAssetsLink, force: false, includePluginRecipes: false });
      expect(await fs.pathExists(sentinel)).toBe(true);
    }

    const vaultRootLink = await makeTempDir("cranefilm-f1e-vault-mr-");
    const mediaReviewLinkPath = path.join(vaultRootLink, mediaReviewDirectory);
    if (await tryCreateDirLink(externalDir, mediaReviewLinkPath)) {
      await removeOrphanedMediaAssets(vaultRootLink, []);
      expect(await fs.pathExists(sentinel)).toBe(true);
      await exportObsidianVault({ projectRoot, outRoot: vaultRootLink, force: false, includePluginRecipes: false });
      expect(await fs.pathExists(sentinel)).toBe(true);
    }
  });

  test("D14a-02: export does not overwrite symlinked vault files or .obsidian UI configs", async () => {
    const projectRoot = await createSyncedProject();
    const externalDir = await makeTempDir("cranefilm-f1e-ext-file-");
    const homeSentinel = path.join(externalDir, "home-sentinel.md");
    const bookmarksSentinel = path.join(externalDir, "bookmarks-sentinel.json");
    await fs.writeFile(homeSentinel, "external-home", "utf8");
    await fs.writeFile(bookmarksSentinel, "{\"keep\":true}\n", "utf8");

    const outRoot = await makeTempDir("cranefilm-f1e-vault-symlinks-");
    const linkedHome = await tryCreateFileLink(homeSentinel, path.join(outRoot, ...projectHomePath.split("/")));
    const linkedBookmarks = await tryCreateFileLink(bookmarksSentinel, path.join(outRoot, ".obsidian", "bookmarks.json"));
    if (!linkedHome && !linkedBookmarks) {
      return;
    }

    const result = await exportObsidianVault({
      projectRoot,
      outRoot,
      force: false,
      includePluginRecipes: false,
      includeObsidianUi: true
    });
    if (linkedHome) {
      expect(await fs.readFile(homeSentinel, "utf8")).toBe("external-home");
      expect(result.operations.find((op) => op.vaultPath === projectHomePath)?.status).toBe("skipped-user-modified");
    }
    if (linkedBookmarks) {
      expect(await fs.readFile(bookmarksSentinel, "utf8")).toBe("{\"keep\":true}\n");
      expect(result.operations.find((op) => op.vaultPath === ".obsidian/bookmarks.json")?.status).toBe("skipped-user-modified");
    }
  });

  test("D14a-03: force rebuild preserves user edits appended to 04_个人笔记/说明.md", async () => {
    const projectRoot = await createSyncedProject();
    const outRoot = await makeTempDir("cranefilm-f1e-vault-notes-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });

    const manifest = (await readProjectionManifest(outRoot)) as ObsidianProjectionManifest;
    await fs.writeFile(
      path.join(outRoot, projectionManifestPath),
      renderProjectionManifest({
        ...manifest,
        files: manifest.files.filter((entry) => entry.vaultPath !== notesIndexPath)
      }),
      "utf8"
    );

    const notesPath = path.join(outRoot, ...notesIndexPath.split("/"));
    const customContent = `${defaultNotesIndexContent}\n我的自定义审阅意见：第 3 镜光线偏暗。\n`;
    await fs.writeFile(notesPath, customContent, "utf8");

    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });
    expect(await fs.readFile(notesPath, "utf8")).toContain("我的自定义审阅意见：第 3 镜光线偏暗。");
  });

  test("D14a-04: user note backup and legacy migration skip symlinked 笔记/ and reject symlinked outRoot", async () => {
    const projectRoot = await createSyncedProject();
    const externalNotesDir = await makeTempDir("cranefilm-f1e-ext-notes-");
    const secretNote = path.join(externalNotesDir, "secret.md");
    await fs.writeFile(secretNote, "# Secret\n\nDo not read or delete.\n", "utf8");

    const outRoot = await makeTempDir("cranefilm-f1e-vault-legacy-notes-");
    const legacyNotesLink = path.join(outRoot, "笔记");
    if (await tryCreateDirLink(externalNotesDir, legacyNotesLink)) {
      await exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: false });
      expect(await fs.pathExists(secretNote)).toBe(true);
      expect(await fs.pathExists(path.join(outRoot, "04_个人笔记", "secret.md"))).toBe(false);
    }

    const realOut = await makeTempDir("cranefilm-f1e-real-out-");
    const symlinkContainer = await makeTempDir("cranefilm-f1e-out-link-parent-");
    const outLink = path.join(symlinkContainer, "linked-vault");
    if (await tryCreateDirLink(realOut, outLink)) {
      await expect(
        exportObsidianVault({ projectRoot, outRoot: outLink, force: false, includePluginRecipes: false })
      ).rejects.toThrow(/non-symlink directory/i);
    }
  });

  test("D14a-05: export refuses to copy symlinked media source pointing outside projectRoot", async () => {
    const projectRoot = await createSyncedProject();
    const externalDir = await makeTempDir("cranefilm-f1e-ext-src-media-");
    const externalFile = path.join(externalDir, "secret-frame.png");
    await fs.writeFile(externalFile, "secret-bytes", "utf8");

    const identity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };
    const fileName = "镜头-001_关键帧-01_v001_c01.png";
    const relMediaPath = `${mediaOutputDirectory(identity)}/${fileName}`;
    const absMediaPath = path.join(projectRoot, ...relMediaPath.split("/"));
    const linked = await tryCreateFileLink(externalFile, absMediaPath);
    if (!linked) {
      return;
    }

    const cand: MediaCandidateRecord = {
      version: 1,
      candidate: 1,
      fileName,
      relativePath: relMediaPath,
      platformStatus: "completed",
      downloadStatus: "downloaded",
      reviewStatus: "unreviewed",
      selected: true
    };
    const record: MediaRecord = {
      identity,
      displayName: "镜头-001 关键帧 01",
      source: "generated",
      currentSelection: fileName,
      candidates: [cand],
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z"
    };
    await fs.outputFile(path.join(projectRoot, ...mediaRecordPath(identity).split("/")), renderMediaRecord(record), "utf8");

    const outRoot = await makeTempDir("cranefilm-f1e-vault-media-src-");
    await expect(
      exportObsidianVault({ projectRoot, outRoot, force: false, includePluginRecipes: false })
    ).rejects.toThrow();
    expect(await fs.pathExists(path.join(outRoot, mediaReviewDirectory, "_素材", "关键帧", "镜头-001", "关键帧-01", fileName))).toBe(false);
  });

  test("D14a-13: mediaReviewPagePath sanitizes Windows reserved device names and trailing dots", () => {
    const conPath = mediaReviewPagePath("character", "CON", "造型-01");
    expect(conPath).toMatch(/^05_素材审阅\/参考素材\/角色\/_CON-[0-9a-f]{8}\/造型-01\.md$/);

    const nulPath = mediaReviewPagePath("keyframe", "镜头-001", "NUL");
    expect(nulPath).toMatch(/^05_素材审阅\/关键帧\/镜头-001\/_NUL-[0-9a-f]{8}\.md$/);

    const dotPath = mediaReviewPagePath("character", "角色-001.", "造型-01");
    expect(dotPath).toMatch(/^05_素材审阅\/参考素材\/角色\/角色-001-[0-9a-f]{8}\/造型-01\.md$/);

    expect(mediaReviewPagePath("keyframe", "镜头-001", "关键帧-01")).toBe("05_素材审阅/关键帧/镜头-001/关键帧-01.md");
  });

  test("D14a-14 & D14a-15: verifyObsidianVault validates dotted/.MD wikilinks, percent-encoded links, and ignores fenced code absolute links", async () => {
    const projectRoot = await createSyncedProject();
    const outRoot = await makeTempDir("cranefilm-f1e-verify-");
    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: false });

    const stageDir = path.join(outRoot, "01_阶段审核", "03_分镜与镜头");
    await fs.ensureDir(stageDir);
    await fs.writeFile(path.join(stageDir, "镜头.md"), "# 镜头\n", "utf8");
    const encodedTarget = "./%E9%95%9C%E5%A4%B4.md";
    const fencedWinPath = ["C:", "demo", "a.md"].join("\\");
    const notePath = path.join(stageDir, "test-links.md");
    await fs.writeFile(
      notePath,
      [
        "# 链接验证",
        "",
        `有效百分号链接：[镜头](${encodedTarget})`,
        "断链带点：[[01_阶段审核/03_分镜与镜头/v1.0 镜头]]",
        "断链大写扩展名：[[missing.MD]]",
        "",
        "```bash",
        `echo "${"file:" + "///example"}"`,
        `echo "${fencedWinPath}"`,
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    const result = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    const broken = result.issues.filter((issue) => issue.code === "broken-obsidian-markdown-link" && issue.path === "01_阶段审核/03_分镜与镜头/test-links.md");
    expect(broken.some((issue) => issue.message.endsWith(": 01_阶段审核/03_分镜与镜头/v1.0 镜头.md"))).toBe(true);
    expect(broken.some((issue) => issue.message.endsWith("missing.MD"))).toBe(true);
    expect(broken.some((issue) => issue.message.endsWith(": 01_阶段审核/03_分镜与镜头/镜头.md"))).toBe(false);
    expect(result.issues.filter((issue) => issue.code === "obsidian-absolute-link" && issue.path === "01_阶段审核/03_分镜与镜头/test-links.md")).toEqual([]);

    await fs.appendFile(notePath, `\n裸绝对链接：${"file:" + "///outside-fence"}\n`, "utf8");
    const withUnfenced = await verifyObsidianVault({ projectRoot, vaultRoot: outRoot });
    expect(withUnfenced.issues.some((issue) => issue.code === "obsidian-absolute-link" && issue.path === "01_阶段审核/03_分镜与镜头/test-links.md")).toBe(true);
  });

  test("D14a-16: group title uses 00_镜头组总览.md H1 and shot hub respects keyframeMode=skip with D63 prompted backfill", () => {
    const groupOverviewPath = "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md";
    const shotPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const sbEmptyPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const shot2Path = "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md";
    const sbPromptedPath = "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-01.md";
    const sourceFiles: ObsidianSourceFile[] = [
      {
        sourcePath: groupOverviewPath,
        sourceKind: "index",
        step: 3,
        title: "开场蒙太奇",
        headingTitle: "开场蒙太奇",
        shotGroupId: "group-001"
      },
      {
        sourcePath: shotPath,
        sourceKind: "storyboard",
        step: 3,
        title: "镜头 001",
        headingTitle: "镜头 001",
        shotGroupId: "group-001",
        shotId: "shot-001"
      },
      {
        sourcePath: sbEmptyPath,
        sourceKind: "storyboard",
        step: 3,
        title: "分镜-01",
        headingTitle: "分镜-01",
        shotGroupId: "group-001",
        keyframeIds: ["keyframe-01"]
      },
      {
        sourcePath: shot2Path,
        sourceKind: "storyboard",
        step: 3,
        title: "镜头 002",
        headingTitle: "镜头 002",
        shotGroupId: "group-001",
        shotId: "shot-002"
      },
      {
        sourcePath: sbPromptedPath,
        sourceKind: "storyboard",
        step: 3,
        title: "分镜-01",
        headingTitle: "分镜-01",
        shotGroupId: "group-001",
        keyframeIds: ["keyframe-01"]
      },
      {
        sourcePath: "04_关键帧生成/00_图片发片提示词总单.md",
        sourceKind: "image-prompt",
        step: 4,
        title: "图片发片提示词总单",
        headingTitle: "图片发片提示词总单"
      }
    ];
    const promptedMap = new Map<string, Set<string>>([
      [sbEmptyPath, new Set<string>()],
      [sbPromptedPath, new Set<string>(["keyframe-01"])]
    ]);
    const files = renderDashboardFiles(
      "demo",
      sourceFiles,
      false,
      undefined,
      null,
      false,
      undefined,
      "skip",
      true,
      "codex",
      promptedMap
    );

    const groupHub = files.find((file) => file.vaultPath === "02_按镜头联查/镜头组/group-001.md")?.content ?? "";
    expect(groupHub).toContain("# 开场蒙太奇");

    const shot1Hub = files.find((file) => file.vaultPath === "02_按镜头联查/单镜头/shot-001.md")?.content ?? "";
    expect(shot1Hub).toContain("[[02_按镜头联查/镜头组/group-001.md|开场蒙太奇]]");
    expect(shot1Hub).toContain("有图片提示词: 否");
    expect(shot1Hub).toContain("图片提示词：已跳过");

    const shot2Hub = files.find((file) => file.vaultPath === "02_按镜头联查/单镜头/shot-002.md")?.content ?? "";
    expect(shot2Hub).toContain("有图片提示词: 是");
    expect(shot2Hub).toContain("关键帧 01（只读总单）");
  });

  test("D14a-17: renderStoryboardPrompts does not link 关键帧-010 when storyboard declares keyframe-01", () => {
    const sourceFiles: ObsidianSourceFile[] = [
      {
        sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        sourceKind: "storyboard",
        step: 3,
        title: "镜头 001",
        shotGroupId: "group-001",
        shotId: "shot-001"
      },
      {
        sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        sourceKind: "storyboard",
        step: 3,
        title: "分镜-01",
        shotGroupId: "group-001",
        keyframeIds: ["keyframe-01"]
      },
      {
        sourcePath: "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md",
        sourceKind: "image-prompt",
        step: 4,
        title: "关键帧-01",
        shotGroupId: "group-001",
        shotId: "shot-001"
      },
      {
        sourcePath: "04_关键帧生成/镜头组-001/镜头-001-关键帧-010.md",
        sourceKind: "image-prompt",
        step: 4,
        title: "关键帧-010",
        shotGroupId: "group-001",
        shotId: "shot-001"
      }
    ];
    const files = renderDashboardFiles("demo", sourceFiles, false, undefined, null, false, undefined, "all", true);
    const sbPage = files.find((file) => file.vaultPath === "02_按镜头联查/内容树/分镜/shot-001/storyboard-01.md")?.content ?? "";
    expect(sbPage).toContain("关键帧-01");
    expect(sbPage).not.toContain("关键帧-010");
  });
});

describe("F1e regression: MCP path and URL redaction", () => {
  test("D14a-06: redactLocalPathsForMcp redacts cursor:// URIs and unquoted paths with spaces or connector words", () => {
    const cursorUri = "cursor:" + "//file/" + ["Users", "alice", "secret.md"].join("/");
    const winConnector = ["C:", "Users", "alice", "film and tv", "secret.txt"].join("\\");
    const posixConnector = "/" + ["Users", "alice", "film and tv", "secret.txt"].join("/");
    const winLongSpaces = ["E:", "a b c d e", "secret.txt"].join("\\");

    expect(redactLocalPathsForMcp(cursorUri)).toBe("<redacted-local-path>");
    expect(redactLocalPathsForMcp(`Error reading ${winConnector}`)).toBe("Error reading <redacted-local-path>");
    expect(redactLocalPathsForMcp(`Error reading ${posixConnector}`)).toBe("Error reading <redacted-local-path>");
    expect(redactLocalPathsForMcp(`Error reading ${winLongSpaces}`)).toBe("Error reading <redacted-local-path>");

    const sanitizer = createMcpPathSanitizer(path.join(os.tmpdir(), "f1e-proj"));
    expect(sanitizer.sanitizeText(cursorUri)).not.toContain("alice");
    expect(sanitizer.sanitizeText(`Error reading ${winConnector}`)).not.toContain("secret.txt");
    expect(sanitizer.sanitizeText(`Error reading ${posixConnector}`)).not.toContain("film and tv");
    expect(sanitizer.sanitizeText(`Error reading ${winLongSpaces}`)).not.toContain("b c d e");
  });

  test("D14a-07: buildMcpLibtvContext redacts embedded URL credentials, query params, and fragments in generationError", async () => {
    const projectRoot = await createSyncedProject();
    const kfSignedUrl = "https://u:p@oss.example.com/a.png?Signature=XYZ&OSSAccessKeyId=123#frag";
    const vidSignedUrl = "https://oss.example.com/v.mp4?token=SECRET_TOKEN&expires=999";
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "proj-f1e",
      updatedAt: "2026-10-22T00:00:00.000Z",
      anchors: [],
      keyframes: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          keyframeId: "keyframe-01",
          nodeId: "node-kf-1",
          prompt: "test prompt",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          referenceTokens: [],
          status: "failed",
          generationError: `Download failed for ${kfSignedUrl}.`
        }
      ],
      videos: [
        {
          groupId: "group-001",
          shotId: "shot-001",
          nodeId: "node-vid-1",
          prompt: "test video prompt",
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          referenceTokens: [],
          keyframePaths: [],
          status: "failed",
          generationError: `Upload failed for ${vidSignedUrl}`
        }
      ]
    });

    const libtv = await buildMcpLibtvContext(projectRoot);
    expect(libtv.keyframes[0]?.generationError).toBe("Download failed for https://oss.example.com/a.png.");
    expect(libtv.videos[0]?.generationError).toBe("Upload failed for https://oss.example.com/v.mp4");
  });
});
