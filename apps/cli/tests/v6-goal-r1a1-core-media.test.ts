import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree, checkContentConsistency, loadMaterialIndex } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import { buildLibTvMediaLocations } from "../src/lib/libtv/media-bridge.js";
import {
  backupFormatId,
  backupManifestFileName,
  backupManifestSchemaVersion,
  collectAbsolutePaths,
  createMediaBackup,
  inspectProjectReferences,
  parseBackupManifest,
  renderBackupManifest,
  restoreMediaBackup,
  sanitizeBackupRelativePath,
  verifyBackup
} from "../src/lib/media-backup.js";
import { importBatchMediaFiles, ingestMediaFiles } from "../src/lib/media-ingest.js";
import {
  markShotVideoProgress,
  mediaRecordPath,
  parseMediaBatchRecord,
  parseMediaRecord,
  readMediaRecord,
  renderMediaBatchRecord,
  renderMediaRecord,
  resolveMediaCandidateFilePath,
  videoPurpose,
  type MediaRecord
} from "../src/lib/media-records.js";
import { parseSettingDocument, verifySettingIds } from "../src/lib/setting-models.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const builtCliEntry = path.resolve(__dirname, "..", "dist", "index.js");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

// 最小合法 PNG 头魔数（8 字节 PNG signature + IHDR 块头），避免触发魔数扩展名不匹配拦截
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

describe("R1-A1 Core, Security, BOM+CRLF, Media & Setting Models Regressions", () => {
  test("A2-01: blocks Zip-Slip paths, case-insensitive same-dir restore, and nested-dir restore", async () => {
    // 1) sanitizeBackupRelativePath rejects traversal, absolute, drive, UNC, null-byte
    expect(sanitizeBackupRelativePath("../evil.txt")).toBeNull();
    expect(sanitizeBackupRelativePath("a/../../evil.txt")).toBeNull();
    expect(sanitizeBackupRelativePath("/etc/passwd")).toBeNull();
    expect(sanitizeBackupRelativePath("C:\\Users\\example\\evil.txt")).toBeNull();
    expect(sanitizeBackupRelativePath("\\\\server\\share\\evil.txt")).toBeNull();
    expect(sanitizeBackupRelativePath("a\0b.txt")).toBeNull();
    expect(sanitizeBackupRelativePath("02_世界设定/_媒体/ok.png")).toBe("02_世界设定/_媒体/ok.png");

    // 2) parseBackupManifest returns undefined on Zip-Slip entry
    const maliciousManifestText = renderBackupManifest({
      format: backupFormatId,
      schemaVersion: backupManifestSchemaVersion,
      createdAt: new Date().toISOString(),
      sourceProjectRoot: "/tmp/demo",
      totalBytes: 4,
      excluded: [],
      entries: [{ relativePath: "../outside.txt", bytes: 4, sha256: "0".repeat(64) }]
    });
    expect(parseBackupManifest(maliciousManifestText)).toBeUndefined();

    // 3) verifyBackup & restoreMediaBackup block Zip-Slip manifest written on disk
    const base = await makeTempDir("avw-r1a1-backup-");
    const backupDir = path.join(base, "backup-evil");
    await fs.ensureDir(backupDir);
    await fs.writeFile(path.join(backupDir, backupManifestFileName), maliciousManifestText, "utf8");
    const verifyRes = await verifyBackup(backupDir);
    expect(verifyRes.ok).toBe(false);
    expect(verifyRes.issues.some((issue) => issue.kind === "missing-manifest" || issue.kind === "unsafe-path")).toBe(true);

    const restoreTarget = path.join(base, "restored");
    const restoreEvil = await restoreMediaBackup(backupDir, restoreTarget);
    expect(restoreEvil.ok).toBe(false);
    expect(restoreEvil.aborted).toBe(true);
    expect(restoreEvil.restored).toEqual([]);
    expect(await fs.pathExists(path.join(base, "outside.txt"))).toBe(false);

    // 4) Valid backup rejects case-insensitive same-dir and nested destination restore
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "backup-src",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const validBackupDir = path.join(base, "valid-backup");
    await createMediaBackup(projectRoot, validBackupDir);

    const caseFlipped =
      process.platform === "win32"
        ? validBackupDir.slice(0, -1) + validBackupDir.slice(-1).toUpperCase()
        : validBackupDir;
    await expect(restoreMediaBackup(validBackupDir, caseFlipped)).rejects.toThrow(/相同或互相包含/u);
    await expect(
      restoreMediaBackup(validBackupDir, path.join(validBackupDir, "nested-out"))
    ).rejects.toThrow(/相同或互相包含/u);
  });

  test("A2-02: handles UTF-8 BOM + CRLF + EOF frontmatter in media records, batch records, and raw defects", async () => {
    const nowIso = new Date().toISOString();
    const renderedRecord = renderMediaRecord({
      identity: { category: "character", objectId: "阿岚", purpose: "三视图" },
      displayName: "阿岚",
      source: "imported",
      currentSelection: "阿岚_三视图_v001_c01.png",
      createdAt: nowIso,
      updatedAt: nowIso,
      candidates: [
        {
          fileName: "阿岚_三视图_v001_c01.png",
          version: 1,
          candidate: 1,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          subtag: "@阿岚三视图",
          known_defects: ["左耳缺耳饰"]
        }
      ]
    });
    // 截取纯 frontmatter 到末尾 `---`（无尾随换行）+ 加 BOM + 转 CRLF
    const frontmatterOnly = renderedRecord.slice(0, renderedRecord.indexOf("\n---\n") + 4);
    const bomCrlfRecord = "\uFEFF" + frontmatterOnly.replace(/\r?\n/gu, "\r\n");

    const parsedRecord = parseMediaRecord(bomCrlfRecord);
    expect(parsedRecord).toBeDefined();
    expect(parsedRecord?.identity.objectId).toBe("阿岚");
    expect(parsedRecord?.candidates).toHaveLength(1);

    const renderedBatch = renderMediaBatchRecord({
      identity: { category: "character", objectId: "阿岚", purpose: "三视图" },
      version: 1,
      mode: "import",
      createdAt: nowIso,
      prompt: "阿岚角色三视图",
      references: [],
      sources: [],
      candidates: [
        {
          candidate: 1,
          fileName: "阿岚_三视图_v001_c01.png",
          complete: true
        }
      ]
    });
    const batchFrontmatterOnly = renderedBatch.slice(0, renderedBatch.indexOf("\n---\n") + 4);
    const bomCrlfBatch = "\uFEFF" + batchFrontmatterOnly.replace(/\r?\n/gu, "\r\n");
    const parsedBatch = parseMediaBatchRecord(bomCrlfBatch);
    expect(parsedBatch).toBeDefined();
    expect(parsedBatch?.version).toBe(1);

    // Raw media defects loaded from BOM + CRLF media record file
    const base = await makeTempDir("avw-r1a1-defects-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "bom-defects",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await fs.outputFile(path.join(projectRoot, "素材记录", "角色-阿岚_三视图.md"), bomCrlfRecord, "utf8");
    const index = await loadMaterialIndex(projectRoot);
    expect(index.tokenKnownDefects?.get("@阿岚三视图")).toEqual(expect.arrayContaining(["左耳缺耳饰"]));

    // Batch import with CRLF prompt file
    const importDir = path.join(base, "batch-imgs");
    await fs.ensureDir(importDir);
    await fs.writeFile(path.join(importDir, "林青_日常_v1.png"), VALID_PNG_BYTES);
    await fs.writeFile(
      path.join(importDir, "角色提示词.md"),
      "\uFEFF" + "## 林青\r\n\r\n```text\r\n中式写实风，青灰布衣角色三视图。\r\n```\r\n",
      "utf8"
    );
    const batchRes = await importBatchMediaFiles({
      projectRoot,
      sourceDir: importDir,
      category: "character",
      dryRun: true
    });
    expect(batchRes.items).toHaveLength(1);
  });

  test("A2-03: UTF-8 BOM + CRLF in content tree, settings, and execution files produce zero false drift", async () => {
    const base = await makeTempDir("avw-r1a1-bom-crlf-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "bom-crlf-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    // BOM + CRLF 角色设定
    const roleMd =
      "\uFEFF" +
      [
        "# 角色设定",
        "",
        "## 阿岚",
        "",
        "- ID：chr-000000000000000000000001",
        "- 主角色：是",
        "- 三视图引用：@阿岚三视图",
        ""
      ].join("\r\n");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "角色设定.md"), roleMd, "utf8");
    const parsedRoles = parseSettingDocument(roleMd, "02_世界设定/角色设定.md");
    expect(parsedRoles.items).toHaveLength(1);
    expect(parsedRoles.items[0]?.id).toBe("chr-000000000000000000000001");

    // BOM + CRLF 内容树镜头与分镜
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "\uFEFF# 场-001 场总览\r\n", "utf8");
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "\uFEFF# 镜头组-001 镜头组总览\r\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      "\uFEFF" +
        [
          "# 镜头 001：晨雾街口",
          "",
          "- 观看顺序：1",
          "- 目标时长：12 秒",
          "",
          "## 一、分镜速览",
          "",
          "<!-- avw:auto:start name=分镜速览 -->",
          "<!-- avw:auto:end name=分镜速览 -->",
          "",
          "## 二、图片提示词",
          "",
          "<!-- avw:auto:start name=图片提示词 -->",
          "<!-- avw:auto:end name=图片提示词 -->",
          "",
          "## 三、完整视频提示词",
          "",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "@阿岚三视图。",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          "",
          "<!-- avw:manual:start name=视频提示词后段 -->",
          "写实电影光影，无配乐、无字幕。",
          "<!-- avw:manual:end name=视频提示词后段 -->",
          ""
        ].join("\r\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      "\uFEFF" +
        [
          "# 分镜-01：推门走出",
          "",
          "## 一、本段正文（画面与动作）",
          "",
          "- **景别与视角**：中景正面。",
          "- **画面与动作**：阿岚推开木门走出晨雾。",
          "- **分镜时长**：12 秒",
          "",
          "## 二、关键帧",
          "",
          "#### 关键帧 01",
          "",
          "- 对应分镜：分镜 1",
          "- 关键时刻：推门瞬间",
          "",
          "```text",
          "@阿岚三视图，清晨雾中推开木门，电影写实光影。避免：塑料质感。",
          "```",
          "",
          "## 三、视频提示词片段",
          "",
          "```text",
          "镜头1：中景，阿岚推门走出晨雾。",
          "```",
          ""
        ].join("\r\n"),
      "utf8"
    );

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.ok).toBe(true);

    // 将生成的 04/05 总单与汇总文件也改写成单个 UTF-8 BOM + CRLF，模拟外部编辑器重新保存
    for (const rel of [
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
      "04_关键帧生成/00_图片发片提示词总单.md",
      "05_视频生成/00_视频发片提示词总单.md"
    ]) {
      const abs = path.join(projectRoot, ...rel.split("/"));
      const raw = (await fs.readFile(abs, "utf8")).replace(/^\uFEFF/u, "");
      await fs.writeFile(abs, "\uFEFF" + raw.replace(/\r?\n/gu, "\r\n"), "utf8");
    }

    const checkRes = await checkContentConsistency(projectRoot);
    expect(checkRes.issues).toEqual([]);
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.filter((i) => i.code.startsWith("content-"))).toEqual([]);
  });

  test("A2-04: markShotVideoProgress preserves failed v001 attempt and credits when later marking passed", async () => {
    const base = await makeTempDir("avw-r1a1-credits-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "video-credits",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });

    const firstFail = await markShotVideoProgress({
      projectRoot,
      shot: "shot-001",
      status: "failed",
      credits: 20,
      note: "首轮肢体穿帮"
    });
    expect(firstFail.candidate.version).toBe(1);

    const secondPass = await markShotVideoProgress({
      projectRoot,
      shot: "shot-001",
      status: "passed",
      credits: 15,
      note: "次轮通过"
    });
    expect(secondPass.candidate.version).toBe(2);
    expect(secondPass.totalCredits).toBe(35);

    const record = await readMediaRecord(projectRoot, {
      category: "video",
      objectId: "镜头-001",
      purpose: videoPurpose
    });
    expect(record?.candidates).toHaveLength(2);
    expect(record?.candidates[0]?.version).toBe(1);
    expect(record?.candidates[0]?.platformStatus).toBe("failed");
    expect(record?.candidates[0]?.credits).toBe(20);
    expect(record?.candidates[1]?.version).toBe(2);
    expect(record?.candidates[1]?.reviewStatus).toBe("accepted");
    expect(record?.candidates[1]?.credits).toBe(15);

    // 正常占位复用仍保持：generated -> passed（同一 shot-002）复用 v001
    const gen = await markShotVideoProgress({
      projectRoot,
      shot: "shot-002",
      status: "generated",
      credits: 12
    });
    expect(gen.candidate.version).toBe(1);
    const passReuse = await markShotVideoProgress({
      projectRoot,
      shot: "shot-002",
      status: "passed"
    });
    expect(passReuse.candidate.version).toBe(1);
    expect(passReuse.totalCredits).toBe(12);
  });

  test("A2-09 (content + libtv): single_file_shot multi-segment keyframes render all Step 4 files and LibTV locations", async () => {
    const base = await makeTempDir("avw-r1a1-singlefile-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "single-file-shot-core",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const configPath = path.join(projectRoot, "project.config.yaml");
    await fs.writeFile(
      configPath,
      (await fs.readFile(configPath, "utf8")).replace(
        "  enhanced_flow:\n    enabled: true",
        "  enhanced_flow:\n    enabled: true\n  single_file_shot: true"
      ),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "场景", "院口", "00_院口.md"),
      [
        "# 院口",
        "- ID：scn-000000000000000000000001",
        "- 需要场景图：是",
        "- 场景图引用：@院口场景图",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "场景", "堂屋", "00_堂屋.md"),
      [
        "# 堂屋",
        "- ID：scn-000000000000000000000002",
        "- 需要场景图：是",
        "- 场景图引用：@堂屋场景图",
        ""
      ].join("\n"),
      "utf8"
    );
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(
      path.join(groupDir, "镜头-001.md"),
      [
        "# 镜头 001：由院入堂",
        "",
        "- 观看顺序：1",
        "- 目标时长：12 秒",
        "",
        "### 分镜 1：院口驻足",
        "",
        "- **画面与动作**：清晨雾中站在 @院口场景图 门口。",
        "",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：推门驻足",
        "",
        "```text",
        "@院口场景图，清晨青石阶与木门，自然散射光。避免：塑料质感。",
        "```",
        "",
        "```text",
        "镜头1：中景，站在 @院口场景图 门口停顿。",
        "```",
        "",
        "### 分镜 2：步入堂屋",
        "",
        "- **画面与动作**：推门进入 @堂屋场景图 温暖灯光。",
        "",
        "#### 关键帧 02",
        "- 对应分镜：分镜 2",
        "- 关键时刻：踏入堂屋",
        "",
        "```text",
        "@堂屋场景图，木桌暖光煤油灯，写实电影质感。避免：霓虹灯。",
        "```",
        "",
        "```text",
        "镜头2：推镜，进入 @堂屋场景图，无配乐、无字幕。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.ok).toBe(true);

    const step4SheetAbs = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    expect(await fs.pathExists(step4SheetAbs)).toBe(true);
    const step4Sheet = await fs.readFile(step4SheetAbs, "utf8");
    const kf1 = step4Sheet.match(/<!-- avw:dispatch:start [^>]*shot=shot-001 keyframe=keyframe-01 -->[\s\S]*?<!-- avw:dispatch:end -->/u)?.[0] ?? "";
    const kf2 = step4Sheet.match(/<!-- avw:dispatch:start [^>]*shot=shot-001 keyframe=keyframe-02 -->[\s\S]*?<!-- avw:dispatch:end -->/u)?.[0] ?? "";
    expect(kf1).toContain("对应分镜：分镜 1");
    expect(kf1).toContain("@院口场景图");
    expect(kf2).toContain("对应分镜：分镜 2");
    expect(kf2).toContain("@堂屋场景图");

    const locations = await buildLibTvMediaLocations(projectRoot);
    expect(locations.shots.get("shot-001")).toEqual(
      expect.objectContaining({
        sceneDirectory: "场-001",
        groupDirectory: "镜头组-001",
        shortTitle: "由院入堂"
      })
    );
  });

  test("A2-10: empty shot (no storyboards yet) does not deadlock between content assemble and content check", async () => {
    const base = await makeTempDir("avw-r1a1-empty-shot-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "empty-shot-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001：待拆镜\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );

    await assembleContentTree(projectRoot, { force: true });
    const check = await checkContentConsistency(projectRoot);
    expect(check.issues.some((issue) => issue.code === "content-execution-stale")).toBe(false);
  });

  test("A2-11, A2-12, A2-13: media ingest cwd-relative file, keyframe canonical purpose, style target, and relativePath/mediaDir", async () => {
    const base = await makeTempDir("avw-r1a1-media-ingest-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "ingest-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const externalDir = path.join(base, "downloads");
    await fs.ensureDir(externalDir);
    const samplePng = path.join(externalDir, "kf01.png");
    await fs.writeFile(samplePng, VALID_PNG_BYTES);

    // A2-11: CLI `media ingest` with relative --file from cwd
    await execFileAsync(
      process.execPath,
      [builtCliEntry, "media", "ingest", "--project", projectRoot, "--target", "keyframe:shot-001/keyframe-01", "--file", "kf01.png"],
      { cwd: externalDir }
    );

    // A2-12: canonical keyframe target wrote canonical 镜头-001_关键帧-01.md (no split 镜头-001_keyframe-01.md)
    const canonicalRecordAbs = path.join(
      projectRoot,
      ...mediaRecordPath({ category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" }).split("/")
    );
    const splitRecordAbs = path.join(projectRoot, "素材记录", "镜头-001_keyframe-01.md");
    expect(await fs.pathExists(canonicalRecordAbs)).toBe(true);
    expect(await fs.pathExists(splitRecordAbs)).toBe(false);

    // A2-12: digitless keyframe target throws CliUserError instead of producing 关键帧-NaN
    await expect(
      ingestMediaFiles({
        projectRoot,
        targets: ["keyframe:shot-001/abc"],
        files: [samplePng]
      })
    ).rejects.toThrow(/无法识别关键帧用途/u);

    // A2-12 + A2-13: `@水墨风格图` target succeeds and writes `relativePath` into candidate
    const stylePng = path.join(externalDir, "ink-style.png");
    await fs.writeFile(stylePng, VALID_PNG_BYTES);
    const styleRes = await ingestMediaFiles({
      projectRoot,
      targets: ["@水墨风格图"],
      files: [stylePng]
    });
    expect(styleRes.items).toHaveLength(1);
    const styleRecord = await readMediaRecord(projectRoot, styleRes.items[0]!.identity);
    expect(styleRecord?.candidates[0]?.relativePath).toBe(styleRes.items[0]!.relativePath);

    // A2-12: importBatchMediaFiles accepts category: "style"
    const styleBatchDir = path.join(base, "style-batch");
    await fs.ensureDir(styleBatchDir);
    await fs.writeFile(path.join(styleBatchDir, "青绿山水风格_v1.png"), VALID_PNG_BYTES);
    const styleBatch = await importBatchMediaFiles({
      projectRoot,
      sourceDir: styleBatchDir,
      category: "style"
    });
    expect(styleBatch.items).toHaveLength(1);
    expect(styleBatch.items[0]!.category).toBe("style");
    const importedStyleRec = await readMediaRecord(projectRoot, styleBatch.items[0]!.identity);
    expect(importedStyleRec?.candidates[0]?.relativePath).toBe(styleBatch.items[0]!.relativePath);

    // A2-13: resolveMediaCandidateFilePath respects candidate.mediaDir before fallback directory
    const customDir = "02_世界设定/_媒体/风格_归档";
    const customFile = "测试风格_风格图_v001_c01.png";
    await fs.outputFile(path.join(projectRoot, ...customDir.split("/"), customFile), Buffer.from("custom"));
    const nowIso = new Date().toISOString();
    const syntheticRecord: MediaRecord = {
      identity: { category: "style", objectId: "测试风格", purpose: "风格图" },
      displayName: "测试风格",
      source: "imported",
      createdAt: nowIso,
      updatedAt: nowIso,
      candidates: [
        {
          fileName: customFile,
          mediaDir: customDir,
          version: 1,
          candidate: 1,
          platformStatus: "completed",
          reviewStatus: "unreviewed",
          downloadStatus: "downloaded",
          selected: true
        }
      ]
    };
    const resolvedPath = resolveMediaCandidateFilePath(projectRoot, syntheticRecord, syntheticRecord.candidates[0]!);
    expect(resolvedPath?.absolutePath).toBe(path.join(projectRoot, ...customDir.split("/"), customFile));
    expect(resolvedPath?.relativePath).toBe(`${customDir}/${customFile}`);
  });

  test("A2-14 (=A3-03): setting-models skips 道具总表/核心道具详述 structural headings, bounds entity end, and closes H3 children cleanly", async () => {
    const propDoc = [
      "# 道具清单",
      "",
      "## 道具总表（一图一标记）",
      "",
      "| 道具 | 标记 |",
      "| --- | --- |",
      "| 青铜灯 | @青铜灯道具图 |",
      "",
      "## 核心道具详述（可选）",
      "",
      "以下列出关键道具细节。",
      "",
      "## 青铜灯",
      "",
      "- ID：prop-000000000000000000000001",
      "- 需要道具图：是",
      "- 道具图引用：@青铜灯道具图",
      "",
      "## 连续性规则",
      "",
      "统一采用 `@道具名道具图`。",
      ""
    ].join("\n");

    const parsedProps = parseSettingDocument(propDoc, "02_世界设定/道具清单.md");
    expect(parsedProps.issues).toEqual([]);
    expect(parsedProps.items).toHaveLength(1);
    expect(parsedProps.items[0]?.name).toBe("青铜灯");
    expect(parsedProps.items[0]?.raw).not.toContain("## 连续性规则");

    const settingIssues = verifySettingIds([{ relPath: "02_世界设定/道具清单.md", content: propDoc }]);
    expect(settingIssues).toEqual([]);

    // 多 H3 子段（含普通非状态 ### 标题）正确闭合 endLine 且不丢最后一行（无 off-by-one）
    const roleDoc = [
      "# 角色设定",
      "",
      "## 林青",
      "",
      "- ID：chr-000000000000000000000001",
      "",
      "### 状态：雨夜装束",
      "- ID：sta-000000000000000000000001",
      "- 服装：深色斗篷最后一行",
      "",
      "### 补充备注",
      "- 备注：此节不应被吞入前一个状态",
      "",
      "### 状态：晴日装束",
      "- ID：sta-000000000000000000000002",
      "- 服装：浅灰布衣最后一行"
    ].join("\n");

    const parsedRole = parseSettingDocument(roleDoc, "02_世界设定/角色设定.md");
    expect(parsedRole.issues).toEqual([]);
    const children = parsedRole.items[0]?.children ?? [];
    expect(children).toHaveLength(2);
    expect(children[0]?.raw).toContain("深色斗篷最后一行");
    expect(children[0]?.raw).not.toContain("补充备注");
    expect(children[1]?.raw).toContain("浅灰布衣最后一行");
  });

  test("A2-17: collectAbsolutePaths and inspectProjectReferences ignore https:// URLs while still detecting real drive paths", async () => {
    expect(
      collectAbsolutePaths("参考链接：[示例网站](https://example.com/demo/video) 与 http://example.org/clip。")
    ).toEqual([]);

    const realDrivePath = ["Z:", "Users", "example", "secret.png"].join("\\");
    expect(collectAbsolutePaths(`绝对路径：${realDrivePath}`)).toEqual([realDrivePath]);

    const base = await makeTempDir("avw-r1a1-urls-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "url-check",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const nowIso = new Date().toISOString();
    const recordWithUrl = renderMediaRecord({
      identity: { category: "character", objectId: "林青", purpose: "三视图" },
      displayName: "林青",
      source: "imported",
      createdAt: nowIso,
      updatedAt: nowIso,
      candidates: [
        {
          fileName: "林青_三视图_v001_c01.png",
          version: 1,
          candidate: 1,
          platformStatus: "completed",
          downloadStatus: "not-downloaded",
          reviewStatus: "unreviewed",
          selected: false,
          note: "参考页面 https://example.com/assets/view"
        }
      ]
    });
    await fs.outputFile(path.join(projectRoot, "素材记录", "角色-林青_三视图.md"), recordWithUrl, "utf8");
    const clean = await inspectProjectReferences(projectRoot);
    expect(clean.valid).toBe(true);
    expect(clean.issues).toEqual([]);

    const recordWithDrive = recordWithUrl.replace("https://example.com/assets/view", realDrivePath);
    await fs.outputFile(path.join(projectRoot, "素材记录", "角色-林青_三视图.md"), recordWithDrive, "utf8");
    const dirty = await inspectProjectReferences(projectRoot);
    expect(dirty.valid).toBe(false);
    expect(dirty.issues.some((issue) => issue.kind === "outside")).toBe(true);
  });
});
