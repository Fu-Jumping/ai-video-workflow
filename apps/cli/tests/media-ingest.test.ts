import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import {
  importBatchMediaFiles,
  ingestMediaFiles,
  normalizeSafeIngestSourceUrl,
  renderBatchImportSummary,
  renderMediaIngestSummary,
  validateExternalSourcePath
} from "../src/lib/media-ingest.js";
import {
  mediaFileSha256,
  parseMediaBatchRecord,
  readMediaRecord,
  verifyMediaRecords,
  writeMediaRecord,
  type MediaIdentity
} from "../src/lib/media-records.js";
import { readReferencesIndexReadOnly } from "../src/lib/references-library.js";
import type { VerificationIssue } from "../src/lib/types.js";

const execFileAsync = promisify(execFile);
const CLI_DIST = path.resolve(import.meta.dirname, "..", "dist", "index.js");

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
  if (ext === ".webm" || ext === ".mkv") {
    return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]), body]);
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

  test("模块 4D：media ingest 支持来源留痕字段（platform/model/prompt/note/sourceUrl），零盘符泄露并拦截非法/签名链接", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const source = await externalFile(tempRoot, "mj-frame.png", "mj-image-bytes");

    expect(() => normalizeSafeIngestSourceUrl("javascript:alert(1)")).toThrow(/仅支持 http:\/\/ 或 https:\/\//u);
    expect(() => normalizeSafeIngestSourceUrl("file:///tmp/secret.png")).toThrow(/仅支持 http:\/\/ 或 https:\/\//u);
    expect(() => normalizeSafeIngestSourceUrl("https://cdn.example.com/a.png?token=secret123")).toThrow(/敏感签名或令牌/u);
    expect(() => normalizeSafeIngestSourceUrl("https://cdn.example.com/a.png?X-Amz-Signature=deadbeef")).toThrow(
      /敏感签名或令牌/u
    );

    const result = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [source],
      platform: "Midjourney",
      model: "v6.1",
      prompt: "cinematic foggy lighthouse at dusk, volumetric rim light",
      note: "外部二次精修版",
      sourceUrl: "https://example.com/gallery/lighthouse-01"
    });

    expect(result.items).toHaveLength(1);
    const record = await readMediaRecord(projectRoot, keyframeIdentity);
    expect(record?.candidates[0]).toMatchObject({
      platform: "Midjourney",
      model: "v6.1",
      sourceUrl: "https://example.com/gallery/lighthouse-01"
    });
    expect(record?.candidates[0]?.note).toContain("外部二次精修版");

    const batchFile = path.join(projectRoot, "素材记录/生成批次/镜头-001_关键帧-01_v001.md");
    const batchRaw = await fs.readFile(batchFile, "utf8");
    const parsedBatch = parseMediaBatchRecord(batchRaw);
    expect(parsedBatch).toMatchObject({
      mode: "import",
      platform: "Midjourney",
      model: "v6.1",
      prompt: "cinematic foggy lighthouse at dusk, volumetric rim light",
      note: "外部二次精修版",
      sourceUrl: "https://example.com/gallery/lighthouse-01"
    });
    expect(parsedBatch?.sources).toEqual([{ kind: "本地导入文件", path: "mj-frame.png" }]);
    // 严禁泄露本机绝对盘符路径
    expect(batchRaw).not.toMatch(/[A-Za-z]:\\/u);
    expect(batchRaw).not.toContain(tempRoot);

    const issues: VerificationIssue[] = [];
    await verifyMediaRecords(projectRoot, issues);
    expect(issues).toEqual([]);
  });

  test("模块 4D：media ingest --target reference 直接收编至参考库（支持 dry-run 与来源留痕）", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const refImg = await externalFile(tempRoot, "moodboard-rain.png", "moodboard-rain-bytes");

    const dryRes = await ingestMediaFiles({
      projectRoot,
      targets: ["reference"],
      files: [refImg],
      platform: "即梦",
      model: "Seedream-3.0",
      prompt: "雨夜霓虹情绪板",
      note: "美术参考",
      sourceUrl: "https://jimeng.jianying.com/ai-tool/home",
      dryRun: true
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.references).toHaveLength(1);
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm", "references.json"))).toBe(false);

    const realRes = await ingestMediaFiles({
      projectRoot,
      targets: ["reference"],
      files: [refImg],
      platform: "即梦",
      model: "Seedream-3.0",
      prompt: "雨夜霓虹情绪板",
      note: "美术参考",
      sourceUrl: "https://jimeng.jianying.com/ai-tool/home"
    });
    expect(realRes.items).toHaveLength(0);
    expect(realRes.references).toHaveLength(1);
    const refItem = realRes.references![0]!;
    expect(refItem.record.relativePath).toMatch(/^assets\/library\/references\/.+\.png$/u);
    expect(await fs.pathExists(path.join(projectRoot, refItem.record.relativePath))).toBe(true);

    const idx = await readReferencesIndexReadOnly(projectRoot);
    expect(idx.ok).toBe(true);
    expect(idx.items).toHaveLength(1);
    expect(idx.items[0]).toMatchObject({
      sourcePlatform: "即梦",
      sourceModel: "Seedream-3.0",
      sourcePrompt: "雨夜霓虹情绪板",
      sourceNote: "美术参考",
      sourceUrl: "https://jimeng.jianying.com/ai-tool/home"
    });
    expect(renderMediaIngestSummary(realRes)).toContain("已登记至 .cranefilm/references.json");
  });

  test("模块 4D：media import-batch 支持来源留痕、--skip-duplicates 对账跳过与显式镜头视频识别", async () => {
    const { projectRoot, tempRoot } = await makeProject();
    const inbox = path.join(tempRoot, "batch-4d");
    await fs.ensureDir(inbox);
    await externalFile(inbox, "角色_阿岚_三视图.png", "alan-triview-bytes");
    await externalFile(inbox, "镜头-001_草稿.mp4", "shot-001-mp4-bytes");
    await externalFile(inbox, "shot-002_rough.mkv", "shot-002-mkv-bytes");
    await externalFile(inbox, "clip_001.mp4", "generic-unmatched-video");

    const first = await importBatchMediaFiles({
      projectRoot,
      sourceDir: inbox,
      platform: "即梦",
      model: "Seedance-2.0",
      note: "外部批量出图"
    });
    expect(first.items.map((item) => item.category).sort()).toEqual(["character", "video", "video"]);
    expect(first.skipped).toContain("clip_001.mp4");
    expect(first.skippedDuplicates).toEqual([]);

    const charRec = await readMediaRecord(projectRoot, {
      category: "character",
      objectId: "阿岚",
      purpose: "三视图"
    });
    expect(charRec?.candidates).toHaveLength(1);
    expect(charRec?.candidates[0]).toMatchObject({
      platform: "即梦",
      model: "Seedance-2.0"
    });
    const charBatchRaw = await fs.readFile(path.join(projectRoot, "素材记录/生成批次/阿岚_三视图_v001.md"), "utf8");
    const parsedCharBatch = parseMediaBatchRecord(charBatchRaw);
    expect(parsedCharBatch).toMatchObject({
      platform: "即梦",
      model: "Seedance-2.0",
      note: "外部批量出图"
    });
    expect(charBatchRaw).not.toMatch(/[A-Za-z]:\\/u);

    const shot1Rec = await readMediaRecord(projectRoot, {
      category: "video",
      objectId: "镜头-001",
      purpose: "视频"
    });
    expect(shot1Rec?.candidates).toHaveLength(1);
    expect(shot1Rec?.candidates[0]?.relativePath).toContain("05_视频生成/场-001/镜头组-001/镜头-001/");

    // 第二次开启 skipDuplicates=true：同目标相同 sha256 全部跳过且对账清单标明「已去重跳过」
    const second = await importBatchMediaFiles({
      projectRoot,
      sourceDir: inbox,
      platform: "即梦",
      model: "Seedance-2.0",
      note: "重复批导",
      skipDuplicates: true
    });
    expect(second.items).toHaveLength(0);
    expect(second.skippedDuplicates).toHaveLength(3);
    expect(second.skippedDuplicates.every((entry) => entry.reason === "已去重跳过")).toBe(true);
    expect(second.reportPath).toBe("工作记录/批量入库对账清单.md");
    const reportText = await fs.readFile(path.join(projectRoot, "工作记录/批量入库对账清单.md"), "utf8");
    expect(reportText).toContain("已去重跳过");
    expect(reportText).toContain("## 已去重跳过");

    // 确认没有新增重复候选文件
    const charRecAfter = await readMediaRecord(projectRoot, {
      category: "character",
      objectId: "阿岚",
      purpose: "三视图"
    });
    expect(charRecAfter?.candidates).toHaveLength(1);

    // 通过 CLI 命令行验证 --platform / --model / --prompt / --source-url 与 --skip-duplicates
    const cliImg = await externalFile(tempRoot, "cli-shot.png", "cli-shot-bytes");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_DIST,
        "media",
        "ingest",
        "--project",
        projectRoot,
        "--target",
        "镜头-001/关键帧-01",
        "--file",
        cliImg,
        "--platform",
        "Kling",
        "--model",
        "kling-2.1",
        "--prompt",
        "stormy pier wide shot",
        "--note",
        "CLI导入验证",
        "--source-url",
        "https://example.com/kling/shot-1",
        "--json"
      ],
      { cwd: projectRoot, env: { ...process.env, AVW_NON_INTERACTIVE: "1" }, windowsHide: true }
    );
    const cliJson = JSON.parse(stdout) as { items: Array<{ relativePath: string }> };
    expect(cliJson.items).toHaveLength(1);
    const cliBatch = parseMediaBatchRecord(
      await fs.readFile(path.join(projectRoot, "素材记录/生成批次/镜头-001_关键帧-01_v001.md"), "utf8")
    );
    expect(cliBatch).toMatchObject({
      platform: "Kling",
      model: "kling-2.1",
      prompt: "stormy pier wide shot",
      note: "CLI导入验证",
      sourceUrl: "https://example.com/kling/shot-1"
    });
  });

  test("P1-2 & P1-3 & P1-4 & P1-5 & P2-6 回归：软链祖先与目标阻断、多控制字符彻底清洗、视频 --approve --enable 不置 selected、Step 0 文档 dry-run 预览与视频汇总文案", async () => {
    const { projectRoot, tempRoot } = await makeProject();

    // 1. P1-2: 源路径祖先目录为符号链接/junction 时被拦截（包含普通目标与 --target reference）
    const realSrcDir = path.join(tempRoot, "real-src-dir");
    await fs.ensureDir(realSrcDir);
    const realImg = await externalFile(realSrcDir, "ancestor-test.png", "ancestor-bytes");
    const linkSrcDir = path.join(tempRoot, "link-src-dir");
    await fs.symlink(realSrcDir, linkSrcDir, process.platform === "win32" ? "junction" : "dir");
    const viaLinkImg = path.join(linkSrcDir, "ancestor-test.png");

    await expect(validateExternalSourcePath(projectRoot, viaLinkImg, "file")).resolves.toBeNull();
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [viaLinkImg] })
    ).rejects.toThrow(/符号链接/u);
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["reference"], files: [viaLinkImg] })
    ).rejects.toThrow(/符号链接/u);

    // 2. P1-2: 目标归档路径为符号链接/junction 时在复制前拦截，且不向外部目标落盘
    const outsideTrap = path.join(tempRoot, "outside-archive-trap");
    await fs.ensureDir(outsideTrap);
    const shotKeyframeDir = path.join(projectRoot, "04_关键帧生成", "场-001", "镜头组-001");
    await fs.ensureDir(shotKeyframeDir);
    await fs.symlink(outsideTrap, path.join(shotKeyframeDir, "镜头-001"), process.platform === "win32" ? "junction" : "dir");
    await expect(
      ingestMediaFiles({ projectRoot, targets: ["镜头-001/关键帧-01"], files: [realImg] })
    ).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outsideTrap)).toEqual([]);
    // 移除陷阱软链，恢复正常目录以便后续校验
    await fs.remove(path.join(shotKeyframeDir, "镜头-001"));

    // 3. P1-3: 多控制字符在 platform / model / note 中被全部清除（无残留）
    const cleanImg = await externalFile(tempRoot, "ctrl-clean.png", "ctrl-clean-bytes");
    await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [cleanImg],
      platform: "Mid\u0000jour\u0007ney\u001b\u007f",
      model: "v\u00018.\u00022\u007f",
      note: "第\u0000一\u0007轮\u001b备注\u007f"
    });
    const recCtrl = await readMediaRecord(projectRoot, keyframeIdentity);
    expect(recCtrl?.candidates[0]?.platform).toBe("Midjourney");
    expect(recCtrl?.candidates[0]?.model).toBe("v8.2");
    expect(recCtrl?.candidates[0]?.note).toContain("第一轮备注");
    expect(/[\u0000-\u001f\u007f]/u.test(recCtrl?.candidates[0]?.platform ?? "")).toBe(false);
    expect(/[\u0000-\u001f\u007f]/u.test(recCtrl?.candidates[0]?.model ?? "")).toBe(false);
    expect(/[\u0000-\u001f\u007f]/u.test(recCtrl?.candidates[0]?.note ?? "")).toBe(false);

    // 4. P1-5: 扩展 URL 拦截（内嵌凭据、credit_token、session_id、x-amz-credential、hash token）
    const credUrl = ["https://", "user", ":", "pass", "@example.com/a.png"].join("");
    expect(() => normalizeSafeIngestSourceUrl(credUrl)).toThrow(/内嵌账号或密码/u);
    expect(() => normalizeSafeIngestSourceUrl("https://cdn.example.com/a.png?credit_token=ct1")).toThrow(/敏感签名或令牌/u);
    expect(() => normalizeSafeIngestSourceUrl("https://cdn.example.com/a.png?session_id=sid1")).toThrow(/敏感签名或令牌/u);
    expect(() => normalizeSafeIngestSourceUrl("https://cdn.example.com/a.png?x-amz-credential=ak")).toThrow(/敏感签名或令牌/u);
    expect(() => normalizeSafeIngestSourceUrl("https://cdn.example.com/a.png#access_token=ht")).toThrow(/敏感签名或令牌/u);

    // 5. P1-4 & P2-6: import-batch --approve --enable 命中视频时不出现 selected:true 而 currentSelection 为空的矛盾，且汇总文案兼容视频
    const batchDir = path.join(tempRoot, "batch-video-enable");
    await fs.ensureDir(batchDir);
    await externalFile(batchDir, "角色_小川_三视图.png", "xiaochuan-img");
    await externalFile(batchDir, "镜头-001_实拍.mp4", "shot-001-vid-bytes");
    await fs.writeFile(path.join(batchDir, "readme.txt"), "skip me\n", "utf8");

    const batchRes = await importBatchMediaFiles({
      projectRoot,
      sourceDir: batchDir,
      approve: true,
      enable: true
    });
    const charRec = await readMediaRecord(projectRoot, {
      category: "character",
      objectId: "小川",
      purpose: "三视图"
    });
    expect(charRec?.candidates[0]?.reviewStatus).toBe("accepted");
    expect(charRec?.candidates[0]?.selected).toBe(true);
    expect(charRec?.active_variants?.[0]?.enabled).toBe(true);

    const vidRec = await readMediaRecord(projectRoot, {
      category: "video",
      objectId: "镜头-001",
      purpose: "视频"
    });
    expect(vidRec?.candidates[0]?.reviewStatus).toBe("accepted");
    expect(vidRec?.candidates[0]?.selected).toBe(false);
    expect(vidRec?.currentSelection).toBeUndefined();
    expect(vidRec?.active_variants).toBeUndefined();

    expect(batchRes.reportMarkdown).toContain("- 入库文件数：2");
    expect(batchRes.reportMarkdown).toContain("- 跳过不支持文件：1");
    expect(renderBatchImportSummary(batchRes)).toContain("已跳过不支持文件：1 个");

    // 6. P2-6: --target reference --dry-run 按项目 Step 0 配置准确预览文档归档桶
    const sampleDoc = path.join(tempRoot, "brief-preview.md");
    await fs.writeFile(sampleDoc, "# 调研文档预览\n", "utf8");

    // makeProject() 默认开启 Step 0（research_step.enabled: true）
    const dryResearch = await ingestMediaFiles({
      projectRoot,
      targets: ["reference"],
      files: [sampleDoc],
      dryRun: true
    });
    expect(dryResearch.references?.[0]?.storageBucket).toBe("research");
    expect(dryResearch.references?.[0]?.record.relativePath).toBe("00_前期研究/_资料库/SRC-0001/raw/brief-preview.md");

    // Step 0 关闭项目则预览 docs 桶
    const scriptParent = await fs.mkdtemp(path.join(os.tmpdir(), "avw-media-script-dry-"));
    tempRoots.push(scriptParent);
    const scriptProj = await createProject({
      targetRoot: scriptParent,
      projectName: "script-only",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    const dryDocs = await ingestMediaFiles({
      projectRoot: scriptProj,
      targets: ["reference"],
      files: [sampleDoc],
      dryRun: true
    });
    expect(dryDocs.references?.[0]?.storageBucket).toBe("docs");
    expect(dryDocs.references?.[0]?.record.relativePath).toBe("assets/library/docs/DOC-0001/raw/brief-preview.md");
  });

  test("I-02 回归：import-batch --category auto 识别显式关键帧图片、命中 --skip-duplicates 精准跳过且不在 02_世界设定/道具/ 生成垃圾目录", async () => {
    const { projectRoot } = await makeProject();
    const extDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-batch-kf-src-"));
    tempRoots.push(extDir);

    // 先通过 media ingest --target "镜头-001/关键帧-01" 入库首张关键帧
    const kf1Src = await externalFile(extDir, "镜头-001_关键帧-01.png", "kf-001-01-identical-bytes");
    const singleIngest = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [kf1Src]
    });
    expect(singleIngest.items).toHaveLength(1);
    expect(singleIngest.items[0]!.relativePath).toContain("04_关键帧生成/");

    // 再在同一外部目录放一张新的显式关键帧（英文命名）与旧关键帧一起跑 import-batch --category auto --skip-duplicates
    await externalFile(extDir, "shot-001-kf-02.png", "kf-001-02-brand-new-bytes");

    const batchRes = await importBatchMediaFiles({
      projectRoot,
      sourceDir: extDir,
      category: "auto",
      skipDuplicates: true
    });

    // 1. 镜头-001_关键帧-01.png 精准匹配已入库的同 SHA-256 关键帧并跳过
    expect(batchRes.skippedDuplicates).toHaveLength(1);
    expect(batchRes.skippedDuplicates[0]).toMatchObject({
      file: "镜头-001_关键帧-01.png",
      reason: "已去重跳过"
    });
    expect(batchRes.skippedDuplicates[0]!.targetIdentity).toContain("镜头-001");
    expect(batchRes.skippedDuplicates[0]!.targetIdentity).toContain("关键帧-01");

    // 2. 新关键帧 shot-001-kf-02.png 精准归类为 keyframe 并落盘至 04_关键帧生成/ 与 素材记录/镜头-001_关键帧-02.md
    expect(batchRes.items).toHaveLength(1);
    const kf2Item = batchRes.items[0]!;
    expect(kf2Item.category).toBe("keyframe");
    expect(kf2Item.classificationSource).toBe("explicit");
    expect(kf2Item.needsReview).toBe(false);
    expect(kf2Item.relativePath).toMatch(/^04_关键帧生成\//u);
    expect(kf2Item.recordPath).toContain("镜头-001_关键帧-02.md");
    await expect(fs.pathExists(kf2Item.archivePath)).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, kf2Item.recordPath))).resolves.toBe(true);

    // 3. 严禁在 02_世界设定/道具/ 下生成任何误归类的垃圾目录或文件
    const propEntriesAfterFirst = (await fs.pathExists(path.join(projectRoot, "02_世界设定", "道具")))
      ? await fs.readdir(path.join(projectRoot, "02_世界设定", "道具"))
      : [];
    expect(propEntriesAfterFirst).toEqual([]);

    // 4. 重复再次运行 import-batch --category auto --skip-duplicates：两张关键帧全部跳过
    const secondRun = await importBatchMediaFiles({
      projectRoot,
      sourceDir: extDir,
      category: "auto",
      skipDuplicates: true
    });
    expect(secondRun.items).toHaveLength(0);
    expect(secondRun.skippedDuplicates).toHaveLength(2);
    const propEntriesAfterSecond = (await fs.pathExists(path.join(projectRoot, "02_世界设定", "道具")))
      ? await fs.readdir(path.join(projectRoot, "02_世界设定", "道具"))
      : [];
    expect(propEntriesAfterSecond).toEqual([]);
  });

  test("P2-3 回归：candidateVideos 分类来源统一为 explicit，--approve --enable 关键帧不越权标 selected:true/active_variants，且 镜头组-001 不误匹配镜头", async () => {
    const { projectRoot } = await makeProject();
    const extDir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-batch-p2-3-"));
    tempRoots.push(extDir);

    await externalFile(extDir, "镜头-001_关键帧-01.png", "kf-001-approve-enable");
    await externalFile(extDir, "镜头-001_实拍.mp4", "vid-001-explicit-source");
    await externalFile(extDir, "镜头组-001_关键帧-01.png", "group-001-not-shot-kf");
    await externalFile(extDir, "镜头组-001.mp4", "group-001-not-shot-vid");

    const batchRes = await importBatchMediaFiles({
      projectRoot,
      sourceDir: extDir,
      category: "auto",
      approve: true,
      enable: true
    });

    // 1. candidateVideos 与 candidateKeyframes 的 classificationSource 均统一为 "explicit"
    const videoItem = batchRes.items.find((item) => item.category === "video");
    const keyframeItem = batchRes.items.find((item) => item.category === "keyframe");
    expect(videoItem?.classificationSource).toBe("explicit");
    expect(keyframeItem?.classificationSource).toBe("explicit");

    // 2. --approve --enable 命中关键帧时：reviewStatus 为 accepted，但绝不越权标 selected:true 或写 active_variants[]
    const kfRec = await readMediaRecord(projectRoot, {
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01"
    });
    expect(kfRec?.candidates[0]?.reviewStatus).toBe("accepted");
    expect(kfRec?.candidates[0]?.selected).toBe(false);
    expect(kfRec?.currentSelection).toBeUndefined();
    expect(kfRec?.active_variants).toBeUndefined();

    // 3. 镜头组-001 防误匹配：镜头组-001.mp4 被跳过，镜头组-001_关键帧-01.png 不归类为 keyframe/shot-001
    expect(batchRes.skipped).toContain("镜头组-001.mp4");
    const groupImgItem = batchRes.items.find((item) => item.target === "镜头组-001_关键帧-01.png");
    expect(groupImgItem).toBeDefined();
    expect(groupImgItem?.category).not.toBe("keyframe");
    expect(groupImgItem?.identity.objectId).not.toBe("镜头-001");
    expect(groupImgItem?.identity.objectId).not.toBe("shot-001");
  });
});
