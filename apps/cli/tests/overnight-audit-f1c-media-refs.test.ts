import fs from "fs-extra";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  DREAMINA_BINDINGS_REL_PATH,
  hasForbiddenBindingKey,
  readDreaminaBindingsReadOnly,
  upsertDreaminaReference
} from "../src/lib/dreamina-bindings.js";
import { createProject } from "../src/lib/init.js";
import { backupManifestFileName, createMediaBackup } from "../src/lib/media-backup.js";
import { mp4DurationSeconds, mp4VideoTrackSize, wavDurationSeconds } from "../src/lib/media-duration.js";
import { activeMediaVariants, primaryMediaCandidate } from "../src/lib/media-human-state.js";
import { importBatchMediaFiles, ingestMediaFiles } from "../src/lib/media-ingest.js";
import { pruneMediaFiles } from "../src/lib/media-prune.js";
import {
  allocateMediaTarget,
  CorruptMediaRecordError,
  existingMediaVersions,
  findExistingMediaFile,
  markShotVideoProgress,
  matchMediaFileName,
  mediaFileSha256,
  mediaRecordPath,
  readMediaRecord,
  reserveMediaBatch,
  writeMediaRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { declaredReferenceAssetTokens } from "../src/lib/reference-assets.js";
import { importProjectReference, readReferencesIndexReadOnly } from "../src/lib/references-library.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

function buildMinimalPng(width = 16, height = 12, salt = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(salt, 0);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc, iend]);
}

function buildMp4Box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, body]);
}

function buildTkhdBody(version: number, width: number, height: number): Buffer {
  const widthOffset = version === 1 ? 88 : 76;
  const body = Buffer.alloc(Math.max(widthOffset + 8, 96));
  body[0] = version;
  body.writeUInt32BE(width * 65536, widthOffset);
  body.writeUInt32BE(height * 65536, widthOffset + 4);
  return body;
}

async function makeTempDir(prefix = "avw-f1c-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function makeProject(startFrom: "research" | "script" = "script"): Promise<{ root: string; projectRoot: string }> {
  const root = await makeTempDir();
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "f1c-demo",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom
  });
  return { root, projectRoot };
}

describe("overnight-audit F1c media, refs & dreamina regressions", () => {
  test("D13a-01: corrupt media record fails closed without overwriting", async () => {
    const { root, projectRoot } = await makeProject();
    const videoIdentity: MediaIdentity = { category: "video", objectId: "镜头-001", purpose: "视频" };
    const recordAbs = path.join(projectRoot, mediaRecordPath(videoIdentity));
    const corruptContent = "---\n记录类型: [unclosed\n---\n# 损坏历史记录\n";
    await fs.outputFile(recordAbs, corruptContent, "utf8");

    await expect(readMediaRecord(projectRoot, videoIdentity)).rejects.toThrow(CorruptMediaRecordError);
    await expect(markShotVideoProgress({ projectRoot, shot: "镜头-001", status: "generated" })).rejects.toThrow(
      CorruptMediaRecordError
    );

    const mp4Path = path.join(root, "clip.mp4");
    const mp4Header = Buffer.alloc(24);
    mp4Header.writeUInt32BE(24, 0);
    mp4Header.write("ftyp", 4, "ascii");
    mp4Header.write("isom", 8, "ascii");
    await fs.writeFile(mp4Path, mp4Header);

    await expect(
      ingestMediaFiles({ projectRoot, targets: ["video:镜头-001/视频"], files: [mp4Path] })
    ).rejects.toThrow(CorruptMediaRecordError);

    expect(await fs.readFile(recordAbs, "utf8")).toBe(corruptContent);
    const recordEntries = await fs.readdir(path.dirname(recordAbs));
    expect(recordEntries.some((name) => name.includes(".bak"))).toBe(false);
  });

  test("D13a-02: allocateMediaTarget checks stem instead of full filename across extensions", async () => {
    const { projectRoot } = await makeProject();
    const identity: MediaIdentity = {
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      mediaDir: "04_关键帧生成/场-001/镜头组-001/镜头-001"
    };
    await fs.outputFile(
      path.join(projectRoot, identity.mediaDir!, "镜头-001_关键帧-01_v001_c01.png"),
      buildMinimalPng()
    );

    const target = await allocateMediaTarget(projectRoot, identity, 1, ".jpg");
    expect(target.candidate).toBe(2);
    expect(target.fileName).toBe("镜头-001_关键帧-01_v001_c02.jpg");
  });

  test("D13a-03: pruneMediaFiles only marks the exact rejected candidate sharing a slot", async () => {
    const { projectRoot } = await makeProject();
    const mediaDir = "02_世界设定/道具/测试道具";
    const identity: MediaIdentity = { category: "prop", objectId: "测试道具", purpose: "道具图", mediaDir };
    const pngName = "测试道具_道具图_v001_c01.png";
    const jpgName = "测试道具_道具图_v001_c01.jpg";
    const pngBuf = buildMinimalPng(16, 12, 1);
    const jpgBuf = Buffer.from("fake-jpg-rejected-candidate");
    await fs.outputFile(path.join(projectRoot, mediaDir, pngName), pngBuf);
    await fs.outputFile(path.join(projectRoot, mediaDir, jpgName), jpgBuf);

    await writeMediaRecord(projectRoot, {
      identity,
      displayName: "测试道具",
      source: "imported",
      currentSelection: pngName,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: pngName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: pngBuf.length,
          sha256: mediaFileSha256(pngBuf),
          mediaDir
        },
        {
          version: 1,
          candidate: 1,
          fileName: jpgName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "rejected",
          selected: false,
          bytes: jpgBuf.length,
          sha256: mediaFileSha256(jpgBuf),
          mediaDir
        }
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const result = await pruneMediaFiles({ projectRoot, dryRun: false });
    expect(result.items.map((item) => item.candidate.fileName)).toEqual([jpgName]);

    const updated = await readMediaRecord(projectRoot, identity);
    expect(updated?.candidates.find((c) => c.fileName === pngName)?.downloadStatus).toBe("downloaded");
    expect(updated?.candidates.find((c) => c.fileName === jpgName)?.downloadStatus).toBe("pruned");
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, pngName))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, mediaDir, jpgName))).toBe(false);
  });

  test("D13a-04: primaryMediaCandidate and activeMediaVariants respect active_variants authority", () => {
    const identity: MediaIdentity = { category: "character", objectId: "老陈", purpose: "三视图" };
    const record: MediaRecord = {
      identity,
      displayName: "老陈",
      source: "imported",
      active_variants: [
        { fileName: "老陈_三视图_v001_c01.png", subtag: "@老陈_A三视图", enabled: false, status: "accepted" },
        { fileName: "老陈_三视图_v002_c01.png", subtag: "@老陈_B三视图", enabled: true, status: "accepted" }
      ],
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "老陈_三视图_v001_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          subtag: "@老陈_A三视图"
        },
        {
          version: 2,
          candidate: 1,
          fileName: "老陈_三视图_v002_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: false,
          subtag: "@老陈_B三视图"
        }
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    expect(primaryMediaCandidate(record)?.fileName).toBe("老陈_三视图_v002_c01.png");

    const emptyVariantsRecord: MediaRecord = { ...record, active_variants: [] };
    expect(activeMediaVariants(emptyVariantsRecord)).toEqual([]);
    expect(primaryMediaCandidate(emptyVariantsRecord)).toBeUndefined();
  });

  test("D13a-05: importBatchMediaFiles clamps >60-char stems and sanitizes dot-only stems", async () => {
    const { root, projectRoot } = await makeProject();
    const batchDir = path.join(root, "batch-in");
    await fs.ensureDir(batchDir);
    const longName = `道具_${"长".repeat(78)}.png`;
    await fs.writeFile(path.join(batchDir, longName), buildMinimalPng(16, 12, 1));
    await fs.writeFile(path.join(batchDir, "@...png"), buildMinimalPng(16, 12, 2));

    const result = await importBatchMediaFiles({ projectRoot, sourceDir: batchDir, category: "prop" });
    expect(result.items).toHaveLength(2);
    for (const item of result.items) {
      expect([...item.identity.objectId].length).toBeLessThanOrEqual(60);
      expect(item.identity.objectId).not.toBe(".");
      expect(item.identity.objectId).not.toBe("..");
    }
    expect(result.items.some((item) => item.identity.objectId === "未命名素材")).toBe(true);
  });

  test("D13a-06: media-records symlinked parent dirs block read/write/reserve escapes", async () => {
    const { root, projectRoot } = await makeProject();
    const outsideDir = path.join(root, "outside-records");
    await fs.ensureDir(outsideDir);
    const recordsDir = path.join(projectRoot, "素材记录");
    await fs.remove(recordsDir);
    await fs.symlink(outsideDir, recordsDir, process.platform === "win32" ? "junction" : "dir");

    const identity: MediaIdentity = { category: "prop", objectId: "茶杯", purpose: "道具图" };
    await expect(readMediaRecord(projectRoot, identity)).rejects.toThrow(/符号链接/u);
    await expect(
      writeMediaRecord(projectRoot, {
        identity,
        displayName: "茶杯",
        source: "generated",
        candidates: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z"
      })
    ).rejects.toThrow(/符号链接/u);
    await expect(
      reserveMediaBatch(projectRoot, { identity, mode: "generate", prompt: "test", references: [], candidates: [], sources: [] })
    ).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outsideDir)).toEqual([]);
  });

  test("D13a-07: atomicWriteUtf8File blocks symlinked batch and report directories inside projectRoot", async () => {
    const { root, projectRoot } = await makeProject();
    const outsideBatches = path.join(root, "outside-batches");
    await fs.ensureDir(outsideBatches);
    const batchesDir = path.join(projectRoot, "素材记录", "生成批次");
    await fs.remove(batchesDir);
    await fs.ensureDir(path.dirname(batchesDir));
    await fs.symlink(outsideBatches, batchesDir, process.platform === "win32" ? "junction" : "dir");

    const srcPng = path.join(root, "tea.png");
    await fs.writeFile(srcPng, buildMinimalPng(16, 12, 3));
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["@茶杯道具图"], files: [srcPng] })
    ).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outsideBatches)).toEqual([]);

    const batchDir = path.join(root, "batch-sym");
    await fs.outputFile(path.join(batchDir, "道具_杯子.png"), buildMinimalPng(16, 12, 4));
    await expect(importBatchMediaFiles({ projectRoot, sourceDir: batchDir, category: "prop" })).rejects.toThrow(
      /符号链接/u
    );
    expect(await fs.readdir(outsideBatches)).toEqual([]);

    // Restore batches dir and symlink 工作记录 to verify report write boundary too.
    await fs.remove(batchesDir);
    const outsideWork = path.join(root, "outside-work");
    await fs.ensureDir(outsideWork);
    const workDir = path.join(projectRoot, "工作记录");
    await fs.remove(workDir);
    await fs.symlink(outsideWork, workDir, process.platform === "win32" ? "junction" : "dir");
    await expect(importBatchMediaFiles({ projectRoot, sourceDir: batchDir, category: "prop" })).rejects.toThrow(
      /符号链接/u
    );
    expect(await fs.readdir(outsideWork)).toEqual([]);
  });

  test("D13a-08: createMediaBackup refuses symlinked manifest target", async () => {
    const { root, projectRoot } = await makeProject();
    const backupRoot = path.join(root, "backup-out");
    await fs.ensureDir(backupRoot);
    const sentinel = path.join(root, "sentinel.json");
    await fs.writeFile(sentinel, "keep-me", "utf8");
    const manifestLink = path.join(backupRoot, backupManifestFileName);

    let fileSymlinkCreated = false;
    try {
      await fs.symlink(sentinel, manifestLink, "file");
      fileSymlinkCreated = true;
    } catch {
      // Unprivileged Windows environments may forbid file symlinks; fall back to directory junction check below.
    }
    if (fileSymlinkCreated) {
      await expect(createMediaBackup(projectRoot, backupRoot)).rejects.toThrow(/符号链接/u);
      expect(await fs.readFile(sentinel, "utf8")).toBe("keep-me");
      await fs.remove(manifestLink);
    }

    const externalDir = path.join(root, "external-manifest-dir");
    await fs.ensureDir(externalDir);
    await fs.symlink(externalDir, manifestLink, process.platform === "win32" ? "junction" : "dir");
    await expect(createMediaBackup(projectRoot, backupRoot)).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(externalDir)).toEqual([]);
  });

  test("D13a-09: container parsers reject invalid mvhd/tkhd versions and oversized WAV data chunk", async () => {
    const dir = await makeTempDir("avw-f1c-dur-");
    const mvhdV2Body = Buffer.alloc(32);
    mvhdV2Body[0] = 2;
    mvhdV2Body.writeUInt32BE(1000, 12);
    mvhdV2Body.writeUInt32BE(5000, 16);
    const badMvhdMp4 = path.join(dir, "bad-mvhd.mp4");
    await fs.writeFile(
      badMvhdMp4,
      Buffer.concat([buildMp4Box("ftyp", Buffer.from("isomiso2")), buildMp4Box("moov", buildMp4Box("mvhd", mvhdV2Body))])
    );
    expect(mp4DurationSeconds(badMvhdMp4)).toBeUndefined();

    const badTkhdMp4 = path.join(dir, "bad-tkhd.mp4");
    await fs.writeFile(
      badTkhdMp4,
      Buffer.concat([
        buildMp4Box("ftyp", Buffer.from("isomiso2")),
        buildMp4Box("moov", buildMp4Box("trak", buildMp4Box("tkhd", buildTkhdBody(2, 1280, 720))))
      ])
    );
    expect(mp4VideoTrackSize(badTkhdMp4)).toBeUndefined();

    const badThenGoodTkhdMp4 = path.join(dir, "bad-then-good-tkhd.mp4");
    await fs.writeFile(
      badThenGoodTkhdMp4,
      Buffer.concat([
        buildMp4Box("ftyp", Buffer.from("isomiso2")),
        buildMp4Box(
          "moov",
          Buffer.concat([
            buildMp4Box("trak", buildMp4Box("tkhd", buildTkhdBody(2, 640, 480))),
            buildMp4Box("trak", buildMp4Box("tkhd", buildTkhdBody(0, 1920, 1080)))
          ])
        )
      ])
    );
    expect(mp4VideoTrackSize(badThenGoodTkhdMp4)).toEqual({ width: 1920, height: 1080 });

    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0);
    fmt.writeUInt16LE(1, 2);
    fmt.writeUInt32LE(8000, 4);
    fmt.writeUInt32LE(8000, 8);
    fmt.writeUInt16LE(1, 12);
    fmt.writeUInt16LE(8, 14);
    const dataHeader = Buffer.alloc(8);
    dataHeader.write("data", 0, "ascii");
    dataHeader.writeUInt32LE(0xffffffff, 4);
    const riff = Buffer.alloc(12);
    riff.write("RIFF", 0, "ascii");
    riff.writeUInt32LE(36, 4);
    riff.write("WAVE", 8, "ascii");
    const badWav = path.join(dir, "bad.wav");
    const fmtHeader = Buffer.alloc(8);
    fmtHeader.write("fmt ", 0, "ascii");
    fmtHeader.writeUInt32LE(fmt.length, 4);
    await fs.writeFile(badWav, Buffer.concat([riff, fmtHeader, fmt, dataHeader, Buffer.alloc(16)]));
    expect(wavDurationSeconds(badWav)).toBeUndefined();
  });

  test("D13a-10: ingestMediaFiles --target reference --dry-run enforces 50 MiB document limit", async () => {
    const { root, projectRoot } = await makeProject();
    const bigDoc = path.join(root, "huge.txt");
    const handle = await fsp.open(bigDoc, "w");
    await handle.truncate(51 * 1024 * 1024);
    await handle.close();

    await expect(
      ingestMediaFiles({ projectRoot, targets: ["reference"], files: [bigDoc], dryRun: true })
    ).rejects.toMatchObject({ code: "reference-too-large" });
  });

  test("D13a-11: importBatchMediaFiles --skip-duplicates re-imports pruned files", async () => {
    const { root, projectRoot } = await makeProject();
    const batchDir = path.join(root, "reimport-batch");
    const filePath = path.join(batchDir, "道具_怀表.png");
    await fs.outputFile(filePath, buildMinimalPng(16, 12, 9));

    const first = await importBatchMediaFiles({ projectRoot, sourceDir: batchDir, category: "prop" });
    expect(first.items).toHaveLength(1);
    const identity = first.items[0]!.identity;
    const record = await readMediaRecord(projectRoot, identity);
    expect(record).toBeDefined();
    await writeMediaRecord(projectRoot, {
      ...record!,
      candidates: record!.candidates.map((c) => ({ ...c, reviewStatus: "rejected", selected: false }))
    });
    const pruned = await pruneMediaFiles({ projectRoot, dryRun: false });
    expect(pruned.items).toHaveLength(1);

    const second = await importBatchMediaFiles({
      projectRoot,
      sourceDir: batchDir,
      category: "prop",
      skipDuplicates: true
    });
    expect(second.items).toHaveLength(1);
    expect(second.skippedDuplicates).toHaveLength(0);
  });

  test("D13a-12: importProjectReference reports research bucket on cross-mode dedupe and flushes index on mid-batch error", async () => {
    const research = await makeProject("research");
    const docPath = path.join(research.root, "note.md");
    await fs.writeFile(docPath, "# 跨模式资料\n内容稳定。", "utf8");

    const first = await importProjectReference(research.projectRoot, { source: docPath });
    expect(first.items[0]?.storageBucket).toBe("research");

    const cfgPath = path.join(research.projectRoot, "project.config.yaml");
    const cfgRaw = await fs.readFile(cfgPath, "utf8");
    await fs.writeFile(
      cfgPath,
      cfgRaw.replace(/research_step:\s*\n\s*enabled:\s*true/u, "research_step:\n    enabled: false"),
      "utf8"
    );

    const second = await importProjectReference(research.projectRoot, { source: docPath });
    expect(second.items[0]?.deduplicated).toBe(true);
    expect(second.items[0]?.storageBucket).toBe("research");

    // Mid-batch failure: first PNG succeeds and sets indexDirty; second doc fails symlink guard on assets/library/docs.
    const scriptProj = await makeProject("script");
    const firstPng = path.join(scriptProj.root, "ok.png");
    const secondDoc = path.join(scriptProj.root, "fail.md");
    await fs.writeFile(firstPng, buildMinimalPng(16, 12, 5));
    await fs.writeFile(secondDoc, "# 触发中断\n", "utf8");
    const extDocs = path.join(scriptProj.root, "ext-docs");
    await fs.ensureDir(extDocs);
    const docsDir = path.join(scriptProj.projectRoot, "assets", "library", "docs");
    await fs.ensureDir(path.dirname(docsDir));
    await fs.symlink(extDocs, docsDir, process.platform === "win32" ? "junction" : "dir");

    await expect(
      importProjectReference(scriptProj.projectRoot, { sources: [firstPng, secondDoc] })
    ).rejects.toThrow(/符号链接/u);

    const index = await readReferencesIndexReadOnly(scriptProj.projectRoot);
    expect(index.ok).toBe(true);
    expect(index.items.some((item) => item.fileName === "ok.png")).toBe(true);
  });

  test("D13a-13: matchMediaFileName enforces video/image extension compatibility and resolveShotVideoMediaDirectory skips .txt files", async () => {
    const { projectRoot } = await makeProject();
    const videoIdentity: MediaIdentity = {
      category: "video",
      objectId: "镜头-001",
      purpose: "视频",
      mediaDir: "05_视频生成/场-001/镜头组-001/镜头-001"
    };
    const keyframeIdentity: MediaIdentity = {
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01"
    };

    expect(matchMediaFileName("镜头-001_封面_v009_c01.png", videoIdentity)).toBe(false);
    expect(matchMediaFileName("镜头-001_v002_c01.mp4", videoIdentity)).toBe(true);
    expect(matchMediaFileName("镜头-001_关键帧-01_v001_c01.mp4", keyframeIdentity)).toBe(false);

    await fs.outputFile(path.join(projectRoot, videoIdentity.mediaDir!, "镜头-001_封面_v009_c01.png"), buildMinimalPng());
    expect(await existingMediaVersions(projectRoot, videoIdentity)).toEqual([]);
    expect(await findExistingMediaFile(projectRoot, videoIdentity)).toBeUndefined();

    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001_笔记.txt"),
      "普通笔记",
      "utf8"
    );
    const progressed = await markShotVideoProgress({ projectRoot, shot: "镜头-001", status: "generated" });
    expect(progressed.record.identity.mediaDir).not.toContain("镜头-001_笔记");
  });

  test("D13a-14: declaredReferenceAssetTokens ignores excluded sections and negated clauses", () => {
    const doc = [
      "# 老陈",
      "- 主角色：是",
      "绑定 @老陈三视图（不绑定 @烧纸灰堆道具图）",
      "",
      "## 负面约束",
      "- 严禁出现 @血迹道具图",
      "",
      "## 六、共同要求",
      "- 绝不带入 @禁区风格图"
    ].join("\n");

    const tokens = declaredReferenceAssetTokens(doc).map((token) => token.token);
    expect(tokens).toContain("@老陈三视图");
    expect(tokens).not.toContain("@烧纸灰堆道具图");
    expect(tokens).not.toContain("@血迹道具图");
    expect(tokens).not.toContain("@禁区风格图");
  });

  test("D13a-15: dreamina-bindings rejects signature/policy keys and invalid mediaType", async () => {
    const { projectRoot } = await makeProject();
    expect(hasForbiddenBindingKey("x-amz-signature")).toBe(true);
    expect(hasForbiddenBindingKey("ossPolicy")).toBe(true);
    expect(hasForbiddenBindingKey("sig")).toBe(true);
    expect(hasForbiddenBindingKey("signal")).toBe(false);

    const bindingsPath = path.join(projectRoot, DREAMINA_BINDINGS_REL_PATH);
    await fs.outputJson(bindingsPath, {
      schemaVersion: 1,
      canvas: null,
      references: {},
      "x-amz-signature": "deadbeef",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    const readRes = await readDreaminaBindingsReadOnly(projectRoot);
    expect(readRes.ok).toBe(false);
    expect(readRes.corrupt).toBe(true);

    await expect(
      upsertDreaminaReference(projectRoot, {
        sha256: "a".repeat(64),
        canvasId: "canvas_1",
        resourceId: "res_1",
        mediaType: "audio" as unknown as "image"
      })
    ).rejects.toThrow(/mediaType/u);
  });
});
