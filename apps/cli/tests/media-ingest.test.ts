import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import { ingestMediaFiles, renderMediaIngestSummary } from "../src/lib/media-ingest.js";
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
    path.join(projectRoot, "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
    "# 镜头 001：雾塔门前\n"
  );
  return { projectRoot, tempRoot };
}

async function externalFile(tempRoot: string, name: string, content: string): Promise<string> {
  const target = path.join(tempRoot, name);
  await fs.writeFile(target, Buffer.from(content, "utf8"));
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
    expect(item.relativePath).toContain("04_图片提示词/场-001/镜头组-001/_媒体/");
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

    expect(result.items[0]!.relativePath).toContain("05_视频提示词/场-001/镜头组-001/_媒体/");
    expect(result.items[1]!.relativePath).toContain("02_世界设定/_媒体/角色/");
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
    expect(record?.identity.mediaDir).toContain("04_图片提示词");

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });
});
