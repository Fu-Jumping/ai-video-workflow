import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import {
  importBatchMediaFiles,
  ingestMediaFiles,
  renderMediaIngestSummary,
  validateExternalSourcePath
} from "../src/lib/media-ingest.js";
import {
  mediaFileSha256,
  readMediaRecord,
  verifyMediaRecords,
  writeMediaRecord,
  type MediaIdentity
} from "../src/lib/media-records.js";
import type { VerificationIssue } from "../src/lib/types.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(): Promise<{ projectRoot: string; tempRoot: string }> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-media-ingest-"));
  tempRoots.push(tempRoot);
  await createProject({
    targetRoot: tempRoot,
    projectName: "ingest-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(tempRoot, "ingest-project");
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
    "# 镜头 001：雾塔门前\n"
  );
  return { projectRoot, tempRoot };
}

function mediaBuffer(name: string, content: string): Buffer {
  const ext = path.extname(name).toLowerCase();
  const body = Buffer.from(content, "utf8");
  if (ext === ".png") {
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), body]);
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), body]);
  }
  if (ext === ".webp") {
    return Buffer.concat([Buffer.from([0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]), body]);
  }
  if (ext === ".bmp") {
    return Buffer.concat([Buffer.from([0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00]), body]);
  }
  if (ext === ".mp4") {
    return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), body]);
  }
  return body;
}

async function externalFile(tempRoot: string, name: string, content: string): Promise<string> {
  const target = path.join(tempRoot, name);
  await fs.writeFile(target, mediaBuffer(name, content));
  return target;
}

const keyframeIdentity: MediaIdentity = { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01" };

describe("阶段二：media ingest 外部素材收编", () => {
  test("单文件按当前短标题与 vNNN_cNN 归档，四态保持未审未选且自检通过", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const source = await externalFile(tempRoot, "downloaded.png", "fake-image-bytes");

    const result = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [source]
    });

    expect(result.items).toHaveLength(1);
    const item = result.items[0]!;
    expect(item.relativePath).toContain("04_关键帧生成/场-001/镜头组-001/镜头-001/");
    expect(item.relativePath).not.toContain("_媒体");
    expect(item.relativePath).toContain("雾塔门前");
    expect(item.relativePath).toMatch(/_v001_c01\.png$/u);
    expect(await fs.pathExists(path.join(projectRoot, item.relativePath))).toBe(true);

    const record = await readMediaRecord(projectRoot, keyframeIdentity);
    expect(record?.source).toBe("imported");
    expect(record?.candidates).toHaveLength(1);
    expect(record?.candidates[0]).toMatchObject({
      version: 1,
      candidate: 1,
      platformStatus: "completed",
      downloadStatus: "downloaded",
      reviewStatus: "unreviewed",
      selected: false
    });
    expect(record?.candidates[0].sha256).toBe(mediaFileSha256(await fs.readFile(source)));

    const batch = path.join(projectRoot, "素材记录/生成批次/镜头-001_关键帧-01_v001.md");
    expect(await fs.pathExists(batch)).toBe(true);
    expect(await fs.readFile(batch, "utf8")).toContain("导入");

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
    expect(renderMediaIngestSummary(result)).toContain("审核仍为「未审」、选用仍为「否」");
  });

  test("一个目标配多个文件时共用轮次、候选号递增且不覆盖", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const first = await externalFile(tempRoot, "a.png", "alpha");
    const second = await externalFile(tempRoot, "b.jpg", "beta");

    const result = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [first, second]
    });

    expect(result.items.map((item) => item.candidate)).toEqual([1, 2]);
    expect(result.items.map((item) => item.version)).toEqual([1, 1]);
    const record = await readMediaRecord(projectRoot, keyframeIdentity);
    expect(record?.candidates.map((item) => item.fileName)).toEqual(
      result.items.map((item) => item.fileName)
    );
    expect(new Set(result.items.map((item) => item.relativePath)).size).toBe(2);

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });

  test("多目标一一配对：镜头视频与 @角色三视图各写各的目录和记录", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const video = await externalFile(tempRoot, "shot.mp4", "fake-video");
    const image = await externalFile(tempRoot, "triview.png", "fake-triview");

    const result = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001", "@阿岚三视图"],
      files: [video, image]
    });

    expect(result.items[0]!.relativePath).toContain("05_视频生成/场-001/镜头组-001/镜头-001/");
    expect(result.items[0]!.relativePath).not.toContain("_媒体");
    expect(result.items[1]!.relativePath).toContain("02_世界设定/角色/阿岚/");
    expect(result.items[1]!.relativePath).not.toContain("_媒体");
    expect(await readMediaRecord(projectRoot, { category: "video", objectId: "镜头-001", purpose: "视频" })).toBeDefined();
    expect(await readMediaRecord(projectRoot, { category: "character", objectId: "阿岚", purpose: "三视图" })).toBeDefined();
  });

  test("dry-run 不复制文件、不写记录", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const source = await externalFile(tempRoot, "dry.png", "dry-run-bytes");

    const result = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [source],
      dryRun: true
    });

    expect(result.dryRun).toBe(true);
    expect(result.items[0]!.relativePath).toContain("_v001_c01.png");
    expect(await fs.pathExists(path.join(projectRoot, result.items[0]!.relativePath))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "素材记录/镜头-001_关键帧-01.md"))).toBe(false);
    expect(renderMediaIngestSummary(result)).toContain("这是预览");
  });

  test("非法扩展名与不存在的源文件报错，不落盘", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const text = await externalFile(tempRoot, "notes.txt", "not media");

    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [text] })
    ).rejects.toThrow(/不支持的媒体扩展名/u);
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [path.join(tempRoot, "missing.png")] })
    ).rejects.toThrow(/源文件不存在/u);
    expect(await fs.pathExists(path.join(projectRoot, "素材记录/镜头-001_关键帧-01.md"))).toBe(false);
  });

  test("追加导入不改动旧候选的人工审核与选用，旧文件目录被冻结", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const oldDir = "02_世界设定/_媒体/角色";
    await fs.outputFile(path.join(projectRoot, oldDir, "镜头-001_旧标题_关键帧-01_v001_c01.png"), "old");
    await writeMediaRecord(projectRoot, {
      identity: { ...keyframeIdentity, mediaDir: oldDir, shortTitle: "旧标题" },
      displayName: "镜头-001 关键帧 01",
      source: "generated",
      currentSelection: "镜头-001_旧标题_关键帧-01_v001_c01.png",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "镜头-001_旧标题_关键帧-01_v001_c01.png",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          bytes: 3,
          sha256: mediaFileSha256("old"),
          mediaDir: oldDir
        }
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    const source = await externalFile(tempRoot, "new.png", "new-bytes");

    const result = await ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [source] });
    const record = await readMediaRecord(projectRoot, keyframeIdentity);

    expect(result.items[0]!.version).toBe(2);
    expect(record?.currentSelection).toContain("旧标题");
    expect(record?.candidates[0]).toMatchObject({ reviewStatus: "accepted", selected: true, mediaDir: oldDir });
    expect(record?.candidates[1]).toMatchObject({ reviewStatus: "unreviewed", selected: false });
    expect(record?.identity.mediaDir).toBe("04_关键帧生成/场-001/镜头组-001/镜头-001");

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });

  test("F-P1-33：阻止工程根目录与受管子目录自吞递归收编，支持大小写归一化检查", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const managedMediaDir = path.join(projectRoot, "04_关键帧生成/场-001/镜头组-001/镜头-001");
    await fs.ensureDir(managedMediaDir);
    const managedFile = await externalFile(managedMediaDir, "existing.png", "already-inside");
    const outputsDir = path.join(projectRoot, "outputs");
    await fs.ensureDir(outputsDir);
    const libraryDir = path.join(projectRoot, "assets", "library");
    await fs.ensureDir(libraryDir);
    const avwUpperDir = path.join(projectRoot, ".AVW");
    await fs.ensureDir(avwUpperDir);

    await expect(validateExternalSourcePath(projectRoot, projectRoot, "directory")).resolves.toBeNull();
    await expect(validateExternalSourcePath(projectRoot, managedMediaDir, "directory")).resolves.toBeNull();
    await expect(validateExternalSourcePath(projectRoot, outputsDir, "directory")).resolves.toBeNull();
    await expect(validateExternalSourcePath(projectRoot, libraryDir, "directory")).resolves.toBeNull();
    await expect(validateExternalSourcePath(projectRoot, avwUpperDir, "directory")).resolves.toBeNull();
    await expect(validateExternalSourcePath(projectRoot, managedFile, "file")).resolves.toBeNull();
    await expect(
      importBatchMediaFiles({ projectRoot, sourceDir: managedMediaDir })
    ).rejects.toThrow(/禁止|受保护|内部目录/u);
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [managedFile] })
    ).rejects.toThrow(/禁止|受保护|内部目录|不存在/u);

    // 工程内未受管的自定义下载目录（如 外部下载）允许作为批导来源
    const customExternalDir = path.join(projectRoot, "外部下载");
    await fs.ensureDir(customExternalDir);
    await expect(validateExternalSourcePath(projectRoot, customExternalDir, "directory")).resolves.toBeTruthy();

    // 工程外目录允许
    const outsideDir = path.join(tempRoot, "outside-inbox");
    await fs.ensureDir(outsideDir);
    await expect(validateExternalSourcePath(projectRoot, outsideDir, "directory")).resolves.toBeTruthy();
  });

  test("F-P1-33：严格校验证件头魔数并支持统一 .bmp，批量 enable:true 绝不将未审候选置为 selected:true", async () => {
    const { projectRoot, tempRoot } = await makeProject();

    // 1. 伪造 .png 后缀的纯文本文件被魔数校验拒绝
    const spoofedPng = path.join(tempRoot, "spoofed.png");
    await fs.writeFile(spoofedPng, Buffer.from("<html>not a png</html>", "utf8"));
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [spoofedPng] })
    ).rejects.toThrow(/文件头魔数与扩展名.*不匹配/u);

    // 2. 空文件被拒绝
    const emptyPng = path.join(tempRoot, "empty.png");
    await fs.writeFile(emptyPng, Buffer.alloc(0));
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [emptyPng] })
    ).rejects.toThrow(/媒体文件为空/u);

    // 3. 合法 .bmp 文件允许收编
    const bmpFile = await externalFile(tempRoot, "frame.bmp", "bmp-pixel-data");
    const bmpRes = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [bmpFile]
    });
    expect(bmpRes.items[0]?.relativePath).toMatch(/\.bmp$/u);

    // 4. importBatchMediaFiles 仅传 enable:true（未传 approve:true）时，候选 reviewStatus=unreviewed 且 selected=false
    const batchInbox = path.join(tempRoot, "batch-unreviewed");
    await fs.ensureDir(batchInbox);
    await externalFile(batchInbox, "老陈_雨夜外套三视图.png", "chen-raincoat");
    const batchRes = await importBatchMediaFiles({
      projectRoot,
      sourceDir: batchInbox,
      enable: true
    });
    expect(batchRes.items).toHaveLength(1);
    const chenRec = await readMediaRecord(projectRoot, {
      category: "character",
      objectId: "老陈_雨夜外套",
      purpose: "三视图"
    });
    expect(chenRec?.candidates[0]?.reviewStatus).toBe("unreviewed");
    expect(chenRec?.candidates[0]?.selected).toBe(false);
    expect(chenRec?.active_variants?.[0]?.enabled).toBe(true);
    expect(chenRec?.active_variants?.[0]?.status).toBe("unreviewed");
  });
});
