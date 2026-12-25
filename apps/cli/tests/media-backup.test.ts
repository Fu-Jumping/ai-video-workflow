import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  backupFormatId,
  backupManifestFileName,
  backupManifestSchemaVersion,
  collectAbsolutePaths,
  createMediaBackup,
  inspectProjectReferences,
  isAllowedBackupEntryRelativePath,
  parseBackupManifest,
  renderBackupManifest,
  restoreMediaBackup,
  sanitizeBackupRelativePath,
  scanBackupEntries,
  verifyBackup
} from "../src/lib/media-backup.js";
import {
  mediaFileStem,
  mediaOutputDirectory,
  writeMediaRecord
} from "../src/lib/media-records.js";
import type { MediaRecord } from "../src/lib/media-records.js";

const tempRoots: string[] = [];

async function makeTempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-media-backup-"));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) await fs.remove(root);
  }
});

function sampleRecord(projectRoot: string, objectId: string): MediaRecord {
  const identity = { category: "character" as const, objectId, purpose: "三视图" };
  const firstFile = mediaFileStem(identity, 1, 1) + ".png";
  const secondFile = mediaFileStem(identity, 2, 1) + ".png";
  return {
    identity,
    displayName: "角色 " + objectId,
    source: "generated",
    currentSelection: firstFile,
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: firstFile,
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "accepted",
        selected: true,
        taskId: "task-" + objectId,
        note: "原位置：" + projectRoot
      },
      {
        version: 2,
        candidate: 1,
        fileName: secondFile,
        platformStatus: "unknown",
        downloadStatus: "unknown",
        reviewStatus: "unreviewed",
        selected: false
      }
    ],
    notes: "工作目录：" + projectRoot,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z"
  };
}

async function seedProject(projectRoot: string): Promise<MediaRecord> {
  const record = sampleRecord(projectRoot, "角色-001");
  await writeMediaRecord(projectRoot, record);
  const directory = mediaOutputDirectory(record.identity);
  for (const candidate of record.candidates) {
    const absolute = path.join(projectRoot, directory, candidate.fileName);
    await fs.ensureDir(path.dirname(absolute));
    await fs.writeFile(absolute, Buffer.from([1, 2, 3, candidate.version]));
  }
  await fs.ensureDir(path.join(projectRoot, "assets/library/角色-001"));
  await fs.writeFile(path.join(projectRoot, "assets/library/角色-001/参考.png"), Buffer.from([9, 9, 9]));
  await fs.ensureDir(path.join(projectRoot, "工作记录/生成记录"));
  await fs.writeFile(path.join(projectRoot, "工作记录/生成记录/说明.md"), "# 说明\n");
  await fs.writeFile(path.join(projectRoot, "project.config.yaml"), "pack: official-ai-video\n");
  return record;
}

describe("media backup", () => {
  it("copies media content and writes a manifest that verifies", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "project");
    const backupRoot = path.join(root, "backup");
    await seedProject(projectRoot);

    const result = await createMediaBackup(projectRoot, backupRoot, { now: new Date("2026-10-22T00:00:00.000Z") });
    expect(result.manifest.entries.length).toBeGreaterThan(0);
    expect(await fs.pathExists(path.join(backupRoot, "备份清单.json"))).toBe(true);
    expect(await fs.pathExists(path.join(backupRoot, "素材记录/角色-001_三视图.md"))).toBe(true);

    const report = await verifyBackup(backupRoot);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.checked).toBe(result.manifest.entries.length);
  });

  it("keeps caches, ide private folders and credentials out of the backup", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "project");
    const backupRoot = path.join(root, "backup");
    await seedProject(projectRoot);
    await fs.ensureDir(path.join(projectRoot, "outputs/.libtv"));
    await fs.writeFile(path.join(projectRoot, "outputs/.libtv/state.json"), "{}");
    await fs.ensureDir(path.join(projectRoot, "outputs/_views/obsidian"));
    await fs.writeFile(path.join(projectRoot, "outputs/_views/obsidian/a.md"), "x");
    await fs.writeFile(path.join(projectRoot, "outputs/credentials.json"), "{}");
    await fs.writeFile(path.join(projectRoot, "assets/library/角色-001/.env"), "SECRET=1");

    const scan = await scanBackupEntries(projectRoot);
    const paths = scan.entries.map((entry) => entry.relativePath);
    expect(paths.some((item) => item.includes(".libtv"))).toBe(false);
    expect(paths.some((item) => item.includes("_views"))).toBe(false);
    expect(paths.some((item) => item.includes("credentials.json"))).toBe(false);
    expect(paths.some((item) => item.includes(".env"))).toBe(false);
    expect(scan.excluded.length).toBeGreaterThan(0);

    await createMediaBackup(projectRoot, backupRoot);
    expect(await fs.pathExists(path.join(backupRoot, "outputs/.libtv/state.json"))).toBe(false);
    expect(await fs.pathExists(path.join(backupRoot, "outputs/credentials.json"))).toBe(false);
  });

  it("reports missing files and hash mismatches instead of claiming success", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "project");
    const backupRoot = path.join(root, "backup");
    await seedProject(projectRoot);
    await createMediaBackup(projectRoot, backupRoot);

    const target = path.join(backupRoot, "assets/library/角色-001/参考.png");
    await fs.writeFile(target, Buffer.from([7, 7, 7]));
    await fs.remove(path.join(backupRoot, "工作记录/生成记录/说明.md"));

    const report = await verifyBackup(backupRoot);
    expect(report.ok).toBe(false);
    expect(report.issues.some((issue) => issue.kind === "hash-mismatch")).toBe(true);
    expect(report.issues.some((issue) => issue.kind === "missing")).toBe(true);
    expect(report.lines.join("\n")).toContain("未通过校验");
  });

  it("refuses a backup directory inside the project", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "project");
    await seedProject(projectRoot);
    await expect(createMediaBackup(projectRoot, path.join(projectRoot, "backup"))).rejects.toThrow();
  });

  it("restores into a new location and rewrites absolute references", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "old-project");
    const backupRoot = path.join(root, "backup");
    const restoredRoot = path.join(root, "new-project");
    await seedProject(projectRoot);
    await createMediaBackup(projectRoot, backupRoot);

    const report = await restoreMediaBackup(backupRoot, restoredRoot);
    expect(report.ok).toBe(true);
    expect(report.restored.length).toBeGreaterThan(0);
    expect(await fs.pathExists(path.join(restoredRoot, "素材记录/角色-001_三视图.md"))).toBe(true);

    const recordText = await fs.readFile(path.join(restoredRoot, "素材记录/角色-001_三视图.md"), "utf8");
    expect(recordText).not.toContain(projectRoot);
    expect(recordText).toContain(restoredRoot);

    const inspection = await inspectProjectReferences(restoredRoot);
    expect(inspection.issues).toEqual([]);
    expect(inspection.valid).toBe(true);
  });

  it("keeps existing files when restoring without explicit overwrite", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "old-project");
    const backupRoot = path.join(root, "backup");
    const restoredRoot = path.join(root, "new-project");
    await seedProject(projectRoot);
    await createMediaBackup(projectRoot, backupRoot);

    const existing = path.join(restoredRoot, "assets/library/角色-001/参考.png");
    await fs.ensureDir(path.dirname(existing));
    await fs.writeFile(existing, Buffer.from([5, 5, 5]));

    const report = await restoreMediaBackup(backupRoot, restoredRoot);
    expect(report.ok).toBe(true);
    expect(report.skippedExisting).toContain("assets/library/角色-001/参考.png");
    expect([...(await fs.readFile(existing))]).toEqual([5, 5, 5]);
  });

  it("aborts the restore without writing anything when the backup does not verify", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "old-project");
    const backupRoot = path.join(root, "backup");
    const restoredRoot = path.join(root, "new-project");
    await seedProject(projectRoot);
    await createMediaBackup(projectRoot, backupRoot);
    await fs.remove(path.join(backupRoot, "assets/library/角色-001/参考.png"));

    const report = await restoreMediaBackup(backupRoot, restoredRoot);
    expect(report.ok).toBe(false);
    expect(report.aborted).toBe(true);
    expect(report.restored).toEqual([]);
    expect(await fs.pathExists(path.join(restoredRoot, "素材记录/角色-001_三视图.md"))).toBe(false);
  });

  it("flags references that still point outside the moved project", async () => {
    const root = await makeTempRoot();
    const projectRoot = path.join(root, "old-project");
    const backupRoot = path.join(root, "backup");
    const restoredRoot = path.join(root, "new-project");
    await seedProject(projectRoot);
    await createMediaBackup(projectRoot, backupRoot);

    const report = await restoreMediaBackup(backupRoot, restoredRoot, { rewriteReferences: false });
    expect(report.ok).toBe(true);

    const inspection = await inspectProjectReferences(restoredRoot);
    expect(inspection.valid).toBe(false);
    expect(inspection.issues.length).toBeGreaterThan(0);
  });

  it("collects Windows and POSIX absolute paths without matching URLs or relative paths", () => {
    const sample = [
      "原位置：/tmp/avw-media-backup-123/old-project",
      "macOS: /var/folders/ab/cdef/T/old-project",
      "外接盘: /Volumes/Media/project",
      "家目录 /home/example/project 与 /Users/example/project",
      "Windows 路径 C:\\Users\\example\\proj",
      "正斜杠 Windows 路径 C:/Users/example/proj",
      "不应匹配 https://example.com/tmp/a ./tmp/a ../tmp/a dir/tmp/a"
    ].join("\n");

    const paths = collectAbsolutePaths(sample);
    expect(paths).toContain("/tmp/avw-media-backup-123/old-project");
    expect(paths).toContain("/var/folders/ab/cdef/T/old-project");
    expect(paths).toContain("/Volumes/Media/project");
    expect(paths).toContain("/home/example/project");
    expect(paths).toContain("/Users/example/project");
    expect(paths).toContain("C:\\Users\\example\\proj");
    expect(paths).toContain("C:/Users/example/proj");
    expect(paths).not.toContain("/Users/example/proj");
    expect(paths.some((item) => item.includes("example.com") || item.endsWith("/tmp/a"))).toBe(false);
  });

  it("U-006: rejects out-of-allowlist, nested excluded, reserved-name, trailing dot/space, forbidden-char, and case-duplicate manifest entries", async () => {
    const rejectedPaths = [
      // Out of backupRootEntries allowlist
      ".git/hooks/post-checkout",
      ".vscode/tasks.json",
      ".env",
      backupManifestFileName,
      "assets/evil.sh",
      "project.config.yaml/evil",
      "PROJECT.CONFIG.YAML",
      "outputs2/x.png",
      // Nested excluded directories & credential filenames inside allowed roots
      "outputs/.git/hooks/post-checkout",
      "02_世界设定/.env",
      "outputs/.vscode/tasks.json",
      "assets/library/a/id_rsa",
      "outputs/.cranefilm/cache/x.bin",
      // Windows reserved device names, trailing dot/space, forbidden chars, control chars
      "outputs/CON",
      "outputs/nul.txt",
      "outputs/COM1/a.png",
      "outputs/LPT9 .png",
      "outputs/bad.",
      "outputs/bad ",
      " outputs/leading.png",
      "outputs/dir /a.png",
      "outputs/dir./a.png",
      "outputs/a<b.png",
      "outputs/a>b.png",
      "outputs/a|b.png",
      "outputs/a?b.png",
      "outputs/a*b.png",
      "outputs/a\"b.png",
      "outputs/a\u0007b.png"
    ];

    for (const badPath of rejectedPaths) {
      expect(isAllowedBackupEntryRelativePath(badPath), `should reject ${JSON.stringify(badPath)}`).toBe(false);
      const manifestText = renderBackupManifest({
        format: backupFormatId,
        schemaVersion: backupManifestSchemaVersion,
        createdAt: "2026-12-25T00:00:00.000Z",
        sourceProjectRoot: "/tmp/source-proj",
        entries: [{ relativePath: badPath, bytes: 4, sha256: "a".repeat(64) }],
        excluded: [],
        totalBytes: 4
      });
      expect(parseBackupManifest(manifestText), `parseBackupManifest must reject ${JSON.stringify(badPath)}`).toBeUndefined();
    }

    // Explicit sanitize checks for reserved names / trailing dot-space / forbidden chars
    expect(sanitizeBackupRelativePath("outputs/CON")).toBeNull();
    expect(sanitizeBackupRelativePath("outputs/nul.txt")).toBeNull();
    expect(sanitizeBackupRelativePath("outputs/COM1/a.png")).toBeNull();
    expect(sanitizeBackupRelativePath("outputs/bad.")).toBeNull();
    expect(sanitizeBackupRelativePath("outputs/bad ")).toBeNull();
    expect(sanitizeBackupRelativePath("outputs/dir /a.png")).toBeNull();
    expect(sanitizeBackupRelativePath("outputs/a<b.png")).toBeNull();

    // Legitimate allowlisted paths remain accepted
    expect(isAllowedBackupEntryRelativePath("project.config.yaml")).toBe(true);
    expect(isAllowedBackupEntryRelativePath("assets/library/角色-001/参考.png")).toBe(true);
    expect(isAllowedBackupEntryRelativePath("outputs/clip.mp4")).toBe(true);
    expect(isAllowedBackupEntryRelativePath("02_世界设定/_媒体/ok.png")).toBe(true);

    // Case-insensitive duplicate detection across all platforms
    const caseDupManifest = renderBackupManifest({
      format: backupFormatId,
      schemaVersion: backupManifestSchemaVersion,
      createdAt: "2026-12-25T00:00:00.000Z",
      sourceProjectRoot: "/tmp/source-proj",
      entries: [
        { relativePath: "outputs/A.png", bytes: 4, sha256: "a".repeat(64) },
        { relativePath: "outputs/a.png", bytes: 4, sha256: "b".repeat(64) }
      ],
      excluded: [],
      totalBytes: 8
    });
    expect(parseBackupManifest(caseDupManifest)).toBeUndefined();

    // End-to-end: malicious backup attempting to drop .git/hooks/post-checkout & .vscode/tasks.json must abort with zero writes
    const root = await makeTempRoot();
    const evilBackup = path.join(root, "evil-backup");
    const targetProject = path.join(root, "target-project");
    await fs.ensureDir(targetProject);

    const hookPayload = Buffer.from("#!/bin/sh\necho owned\n", "utf8");
    const hookFile = path.join(evilBackup, ".git", "hooks", "post-checkout");
    await fs.ensureDir(path.dirname(hookFile));
    await fs.writeFile(hookFile, hookPayload);
    const legitPayload = Buffer.from([1, 2, 3, 4]);
    const legitFile = path.join(evilBackup, "outputs", "ok.png");
    await fs.ensureDir(path.dirname(legitFile));
    await fs.writeFile(legitFile, legitPayload);

    const evilManifest = renderBackupManifest({
      format: backupFormatId,
      schemaVersion: backupManifestSchemaVersion,
      createdAt: "2026-12-25T00:00:00.000Z",
      sourceProjectRoot: "/tmp/evil-src",
      entries: [
        { relativePath: "outputs/ok.png", bytes: legitPayload.length, sha256: "a".repeat(64) },
        { relativePath: ".git/hooks/post-checkout", bytes: hookPayload.length, sha256: "b".repeat(64) }
      ],
      excluded: [],
      totalBytes: legitPayload.length + hookPayload.length
    });
    await fs.writeFile(path.join(evilBackup, backupManifestFileName), evilManifest, "utf8");

    const verifyReport = await verifyBackup(evilBackup);
    expect(verifyReport.ok).toBe(false);

    const restoreReport = await restoreMediaBackup(evilBackup, targetProject, { allowOverwrite: false });
    expect(restoreReport.ok).toBe(false);
    expect(restoreReport.aborted).toBe(true);
    expect(restoreReport.restored).toEqual([]);
    expect(await fs.pathExists(path.join(targetProject, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(await fs.pathExists(path.join(targetProject, "outputs", "ok.png"))).toBe(false);
  });
});
