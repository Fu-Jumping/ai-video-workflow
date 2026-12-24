import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { assertNoSymlinkInsideRoot } from "../src/lib/fs-utils.js";
import { createProject } from "../src/lib/init.js";
import { buildDraftJson, buildDraftPlan } from "../src/lib/jianying-draft.js";
import { renderJianyingEdlMarkdown } from "../src/lib/jianying-edl.js";
import { cleanInProjectObsidianView, parseCleanViewFilter } from "../src/lib/maintenance.js";
import {
  createMediaBackup,
  isBackupExcludedRelativePath,
  parseBackupManifest,
  readBackupManifest,
  restoreMediaBackup,
  rewriteRestoredReferences,
  verifyBackup
} from "../src/lib/media-backup.js";
import { pruneMediaFiles } from "../src/lib/media-prune.js";
import {
  mediaFileSha256,
  mediaRecordPath,
  parseMediaRecord,
  readMediaRecord,
  renderMediaRecord,
  resolveMediaFilePath,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { buildMigrationPreview } from "../src/lib/migration-preview.js";
import { assertCanInitializeProject } from "../src/lib/project-root.js";
import { ingestResearchSource } from "../src/lib/research.js";
import {
  acceptReviewFiles,
  ReviewQueueError,
  UNPUSHED_BATCH_ID
} from "../src/lib/review-queue.js";
import {
  checkRoughCutPlan,
  exportMediaPack,
  readRoughCutTableRows,
  refreshRoughCutPlan,
  ROUGH_CUT_PLAN_FILE
} from "../src/lib/roughcut.js";
import { resolveInProjectObsidianView } from "../src/lib/view-layer.js";
import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    await fs.remove(root).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function makeProject(projectName = "proj"): Promise<string> {
  const root = await makeTempDir("avw-track-a-");
  await createProject({
    targetRoot: root,
    projectName,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  return path.join(root, projectName);
}

async function createDirLink(target: string, linkPath: string): Promise<void> {
  await fs.ensureDir(path.dirname(linkPath));
  await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function makeCandidate(fileName: string, version: number, overrides: Partial<MediaCandidateRecord> = {}): MediaCandidateRecord {
  const content = "v" + version;
  return {
    version,
    candidate: 1,
    fileName,
    platformStatus: "completed",
    downloadStatus: "downloaded",
    reviewStatus: "unreviewed",
    selected: false,
    bytes: content.length,
    sha256: mediaFileSha256(content),
    ...overrides
  };
}

describe("Track A audit regressions", () => {
  test("media-backup: case-insensitive exclusions and nested .cranefilm/cache", () => {
    expect(isBackupExcludedRelativePath("outputs/.GIT/config")).toBe(true);
    expect(isBackupExcludedRelativePath("outputs/NODE_MODULES/pkg/index.js")).toBe(true);
    expect(isBackupExcludedRelativePath("outputs/.AvW/CaChE/tmp.bin")).toBe(true);
    expect(isBackupExcludedRelativePath("sub/dir/.cranefilm/cache/nested.bin")).toBe(true);
    expect(isBackupExcludedRelativePath("outputs/normal/frame.png")).toBe(false);
  });

  test("media-backup: manifest validation rejects wrong version, duplicate paths, totalBytes mismatch, colons, bad integers", () => {
    const base = {
      备份格式: "avw-media-backup",
      清单版本: 1,
      总字节: 5,
      文件: [{ 相对路径: "outputs/a.png", 字节: 5, sha256: "abc" }]
    };
    expect(parseBackupManifest(JSON.stringify(base))).toBeDefined();
    expect(parseBackupManifest(JSON.stringify({ ...base, 清单版本: 2 }))).toBeUndefined();
    expect(parseBackupManifest(JSON.stringify({ ...base, 总字节: 6 }))).toBeUndefined();
    expect(
      parseBackupManifest(
        JSON.stringify({
          ...base,
          总字节: 10,
          文件: [
            { 相对路径: "outputs/a.png", 字节: 5, sha256: "abc" },
            { 相对路径: "outputs/a.png", 字节: 5, sha256: "def" }
          ]
        })
      )
    ).toBeUndefined();
    expect(
      parseBackupManifest(
        JSON.stringify({
          ...base,
          文件: [{ 相对路径: "outputs/bad:name.png", 字节: 5, sha256: "abc" }]
        })
      )
    ).toBeUndefined();
    expect(
      parseBackupManifest(
        JSON.stringify({
          ...base,
          文件: [{ 相对路径: "outputs/a.png", 字节: "5px", sha256: "abc" }]
        })
      )
    ).toBeUndefined();
  });

  test("media-backup: rejects overlapping symlink backup target and skips rewriting skipped existing files", async () => {
    const root = await makeTempDir("avw-backup-sym-");
    const projectRoot = path.join(root, "old-project");
    const backupRoot = path.join(root, "backup");
    const restoredRoot = path.join(root, "new-project");
    const linkedBackup = path.join(root, "linked-backup-into-project");
    const insideTarget = path.join(projectRoot, "nested-backup-dir");
    await fs.ensureDir(insideTarget);
    await createDirLink(insideTarget, linkedBackup);

    await fs.outputFile(path.join(projectRoot, "project.config.yaml"), `note: ${projectRoot}\n`, "utf8");
    await fs.outputFile(path.join(projectRoot, "工作记录/生成记录/说明.md"), `原目录：${projectRoot}\n`, "utf8");

    await expect(createMediaBackup(projectRoot, linkedBackup)).rejects.toThrow(/不能放在源项目目录里|互相包含/u);

    await createMediaBackup(projectRoot, backupRoot);
    const verified = await verifyBackup(backupRoot);
    expect(verified.ok).toBe(true);
    expect(await readBackupManifest(backupRoot)).toBeDefined();

    // Seed an existing file in restoredRoot containing old projectRoot; restore with allowOverwrite: false must NOT rewrite it.
    const preExisting = path.join(restoredRoot, "工作记录/生成记录/说明.md");
    await fs.outputFile(preExisting, `旧内容不应被改写：${projectRoot}\n`, "utf8");
    const report = await restoreMediaBackup(backupRoot, restoredRoot, { allowOverwrite: false });
    expect(report.ok).toBe(true);
    expect(report.skippedExisting).toContain("工作记录/生成记录/说明.md");
    expect(await fs.readFile(preExisting, "utf8")).toBe(`旧内容不应被改写：${projectRoot}\n`);

    // Rewriting into a directory that contains a symlinked folder skips the symlink safely.
    const outsideDir = path.join(root, "outside");
    await fs.outputFile(path.join(outsideDir, "a.md"), `keep ${projectRoot}\n`, "utf8");
    const symSub = path.join(restoredRoot, "01_概念策划");
    await createDirLink(outsideDir, symSub);
    await rewriteRestoredReferences(restoredRoot, [projectRoot], restoredRoot);
    expect(await fs.readFile(path.join(outsideDir, "a.md"), "utf8")).toBe(`keep ${projectRoot}\n`);
  });

  test("media-prune: protects duplicate filenames, win32 casing, and rejects intermediate directory symlinks", async () => {
    const projectRoot = await makeProject();
    const mediaDir = "02_世界设定/_媒体/角色";
    const identity: MediaIdentity = { category: "character", objectId: "角色-001", purpose: "三视图", mediaDir };
    const sharedFile = "角色-001_三视图_v001_c01.png";
    await fs.outputFile(path.join(projectRoot, mediaDir, sharedFile), "v1");

    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "角色-001 三视图",
      source: "generated",
      currentSelection: process.platform === "win32" ? sharedFile.toUpperCase() : sharedFile,
      candidates: [
        makeCandidate(sharedFile, 1, { reviewStatus: "rejected", mediaDir }),
        makeCandidate(sharedFile, 2, { reviewStatus: "accepted", selected: true, mediaDir })
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const dupResult = await pruneMediaFiles({ projectRoot });
    expect(dupResult.items).toHaveLength(0);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, sharedFile))).toBe(true);
    const updated = await readMediaRecord(projectRoot, identity);
    expect(updated?.candidates[0]?.downloadStatus).toBe("downloaded");

    // Intermediate directory symlink inside projectRoot must be rejected.
    const outsideDir = await makeTempDir("avw-prune-outside-");
    const targetOutside = path.join(outsideDir, "角色-002_三视图_v001_c01.png");
    await fs.writeFile(targetOutside, "v1");
    const symlinkMediaDir = "02_世界设定/_媒体/链接角色";
    await createDirLink(outsideDir, path.join(projectRoot, symlinkMediaDir));
    const linkIdentity: MediaIdentity = {
      category: "character",
      objectId: "角色-002",
      purpose: "三视图",
      mediaDir: symlinkMediaDir
    };
    await writeMediaRecord(projectRoot, {
      identity: linkIdentity,
      displayName: "角色-002 三视图",
      source: "generated",
      candidates: [makeCandidate("角色-002_三视图_v001_c01.png", 1, { reviewStatus: "rejected", mediaDir: symlinkMediaDir })],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    const linkResult = await pruneMediaFiles({ projectRoot });
    expect(linkResult.items).toHaveLength(0);
    expect(await fs.pathExists(targetOutside)).toBe(true);
  });

  test("review-queue: missing baseline fails closed for explicit-batch keep while keeping __unpushed__ empty", async () => {
    const projectRoot = await makeProject();
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));

    // Explicit batch keep must fail with review-baseline-missing (409).
    await expect(
      acceptReviewFiles(projectRoot, { batchId: "batch-001", relPaths: ["01_概念策划/故事内核.md"] })
    ).rejects.toMatchObject({ code: "review-baseline-missing", httpStatus: 409 });

    // __unpushed__ must not auto-initialize baseline.
    try {
      await acceptReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: ["01_概念策划/故事内核.md"] });
      expect.unreachable("should fail with review-file-not-in-batch");
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewQueueError);
      expect((error as ReviewQueueError).code).toBe("review-file-not-in-batch");
    }
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"))).toBe(false);
  });

  test("migration-preview: image prompt referencing nonexistent storyboard segment becomes conflict", async () => {
    const projectRoot = await makeProject();
    const configPath = path.join(projectRoot, "project.config.yaml");
    const cfg = parseYaml(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    delete cfg.content;
    await fs.writeFile(configPath, stringifyYaml(cfg), "utf8");
    await fs.remove(path.join(projectRoot, "03_分镜与镜头"));

    await fs.outputFile(
      path.join(projectRoot, "03_分镜脚本/镜头组-001/镜头-001.md"),
      "# 镜头 001：开场\n\n### 分镜 1\n\n画面 1。\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "04_图片提示词/镜头组-001/镜头-001-关键帧-01.md"),
      "# 镜头 001 关键帧 01\n\n- 对应分镜：分镜 9\n\n```text\n不存在分镜 9\n```\n",
      "utf8"
    );

    const preview = await buildMigrationPreview(projectRoot);
    const entry = preview.entries.find((item) => item.sourceRelPath.includes("关键帧-01"));
    expect(entry?.action).toBe("conflict");
    expect(entry?.reason).toContain("不存在该分镜段");
  });

  test("roughcut & jianying-draft: rejects duplicate rows, non-digit order tokens, traversal filenames, and normalizes draftsRoot", async () => {
    const projectRoot = await makeProject();
    const shotDir = "03_分镜与镜头/场-001/镜头组-001/镜头-001";
    await fs.outputFile(path.join(projectRoot, shotDir, "00_镜头-001.md"), "# 镜头 001：测试\n\n- 观看顺序：1\n", "utf8");
    await fs.outputFile(path.join(projectRoot, shotDir, "分镜-01.md"), "# 分镜-01\n\n## 三、视频提示词片段\n\n```text\n镜头1：动。\n```\n", "utf8");
    await refreshRoughCutPlan(projectRoot);

    const planAbs = path.join(projectRoot, ROUGH_CUT_PLAN_FILE);
    const raw = await fs.readFile(planAbs, "utf8");
    const rowMatch = raw.match(/^\| 1 \|[^\n]+$/mu);
    expect(rowMatch).not.toBeNull();
    const rowLine = rowMatch![0]!;
    const duplicate = raw.replace(rowLine, `${rowLine}\n${rowLine.replace(/^\| 1 \|/u, "| 2 |")}`);
    await fs.writeFile(planAbs, duplicate, "utf8");
    const parsedDup = await readRoughCutTableRows(projectRoot);
    expect(parsedDup?.duplicateShotKeys).toEqual(["场-001/镜头组-001/镜头-001"]);
    const checkedDup = await checkRoughCutPlan(projectRoot);
    expect(checkedDup.issues.some((i) => i.code === "roughcut-plan-mismatch" && i.message.includes("重复"))).toBe(true);

    const outDir = path.join(path.dirname(projectRoot), "pack-dup");
    const packDup = await exportMediaPack(projectRoot, outDir);
    expect(packDup.ok).toBe(false);
    const draftDup = await buildDraftPlan(projectRoot, "dup-draft");
    expect(draftDup.issues.some((i) => i.code === "roughcut-plan-mismatch")).toBe(true);

    // Non-digit order token like "1abc" must be ignored by strict parser.
    await fs.writeFile(planAbs, raw.replace(rowLine, rowLine.replace(/^\| 1 \|/u, "| 1abc |")), "utf8");
    const parsedBadOrder = await readRoughCutTableRows(projectRoot);
    expect(parsedBadOrder?.cutOrders.size).toBe(0);

    // Verify buildDraftJson normalizes draft_root_path to POSIX slashes.
    const json = buildDraftJson(
      { draftName: "norm", segments: [], skipped: [], totalDurationMicros: 0, issues: [] },
      {
        ids: { draftId: "D", timelineId: "T", projectId: "P", trackId: "TR" },
        nowMicros: 1,
        canvas: { width: 1920, height: 1080 },
        profile: { jianying: "11.6.0.14552", sha256: "X", newVersion: "189.0.0", appVersion: "11.6.0" },
        draftDir: "C:\\drafts\\norm",
        draftsRoot: "C:\\drafts",
        draftName: "norm",
        totalDurationMicros: 0,
        materialsSizeBytes: 0
      }
    );
    expect(json.meta.draft_root_path).toBe("C:/drafts");
  });

  test("maintenance: rejects symlinked vault, detects .git file worktrees, and anchors shotId matching", async () => {
    const projectRoot = await makeProject();
    const outsideVault = await makeTempDir("avw-vault-outside-");
    const vaultRoot = resolveInProjectObsidianView(projectRoot);
    await createDirLink(outsideVault, vaultRoot);
    await expect(cleanInProjectObsidianView({ projectRoot })).rejects.toThrow(/non-symlink directory/u);

    // Replace symlink with real vault containing a .git file (worktree marker).
    await fs.unlink(vaultRoot);
    await fs.ensureDir(vaultRoot);
    await fs.writeFile(path.join(vaultRoot, ".git"), "gitdir: /somewhere\n", "utf8");
    await expect(cleanInProjectObsidianView({ projectRoot })).rejects.toThrow(/containing \.git/u);

    // Anchored shotId matching: shot-001 filter must not match shot-0010.md.
    await fs.remove(path.join(vaultRoot, ".git"));
    await fs.outputFile(path.join(vaultRoot, "02_按镜头联查/单镜头/shot-001.md"), "1");
    await fs.outputFile(path.join(vaultRoot, "02_按镜头联查/单镜头/shot-0010.md"), "10");
    await fs.outputFile(
      path.join(vaultRoot, "投影清单.json"),
      JSON.stringify({
        generator: "cranefilm",
        files: [
          { vaultPath: "02_按镜头联查/单镜头/shot-001.md" },
          { vaultPath: "02_按镜头联查/单镜头/shot-0010.md" }
        ]
      }),
      "utf8"
    );
    const cleaned = await cleanInProjectObsidianView({
      projectRoot,
      dryRun: true,
      filter: parseCleanViewFilter({ shots: ["shot-001"] })
    });
    expect(cleaned.operations.map((op) => op.vaultPath)).toEqual(["02_按镜头联查/单镜头/shot-001.md"]);
  });

  test("media-records: guards traversal fileName values in resolveMediaFilePath while preserving parseMediaRecord contract", async () => {
    const projectRoot = await makeProject("mr-proj");
    const identity: MediaIdentity = { category: "character", objectId: "角色-001", purpose: "三视图" };
    const record: MediaRecord = {
      identity,
      displayName: "角色",
      source: "generated",
      candidates: [
        makeCandidate("../evil.png", 1),
        makeCandidate("a/b.png", 2),
        makeCandidate("a\\b.png", 3),
        makeCandidate("C:evil.png", 4),
        makeCandidate("valid_v005_c01.png", 5)
      ],
      active_variants: [
        { fileName: "../bad.png", enabled: true, status: "accepted" },
        { fileName: "good_v001_c01.png", enabled: true, status: "accepted" }
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const parsed = parseMediaRecord(renderMediaRecord(record));
    expect(parsed?.candidates).toHaveLength(5);
    expect(parsed?.active_variants).toHaveLength(2);
    for (const bad of ["../evil.png", "a/b.png", "a\\b.png", "C:evil.png", "bad\0name.png"]) {
      await expect(
        resolveMediaFilePath(projectRoot, identity, makeCandidate(bad, 1))
      ).resolves.toBeUndefined();
    }
    expect(mediaRecordPath(identity)).toContain("角色-001");
  });

  test("fs-utils, project-root, research, jianying-edl hardening", async () => {
    const root = await makeTempDir("avw-misc-");
    const outside = await makeTempDir("avw-misc-out-");
    const linkTarget = path.join(root, "linked-project");
    await createDirLink(outside, linkTarget);
    await expect(assertCanInitializeProject(root, "linked-project", true)).rejects.toThrow(/symbolic link/u);
    await expect(assertNoSymlinkInsideRoot(root, path.join(linkTarget, "file.md"))).rejects.toThrow(/符号链接/u);

    const edl = renderJianyingEdlMarkdown([
      {
        watchOrder: 1,
        shotId: "shot-001",
        sceneId: "scene-001",
        category: "转场/叠化",
        description: "叠化",
        sourcePath: "03_分镜与镜头/场-001/镜头(1)/镜头[001].md"
      }
    ]);
    expect(edl).toContain("(<../03_分镜与镜头/场-001/镜头(1)/镜头[001].md>)");

    const projectRoot = await makeProject("research-proj");
    const ingested = await ingestResearchSource({
      projectRoot,
      source: "https://example.com/a'b?x=$(id)&y=1",
      platform: "web",
      runtime: "toolbox",
      withComments: false,
      commentLimit: 0,
      dryRun: true
    });
    expect(ingested.toolboxCommand).toContain("'https://example.com/a'\\''b?x=$(id)&y=1'");
  });
});
