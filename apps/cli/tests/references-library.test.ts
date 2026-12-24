import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { STEP0_FILES } from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import {
  importProjectReference,
  listProjectReferences,
  normalizeSafeReferenceUrl,
  readReferencesIndexReadOnly
} from "../src/lib/references-library.js";
import { ingestResearchInbox, ingestResearchSource } from "../src/lib/research.js";
import { verifyProject } from "../src/lib/verify.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

function buildMinimalPng(width = 16, height = 12): Buffer {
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
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc, iend]);
}

function buildMinimalMp4(tag = "avw1"): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(24, 0);
  head.write("ftyp", 4, "ascii");
  head.write("isom", 8, "ascii");
  head.write(tag.slice(0, 4).padEnd(4, "0"), 16, "ascii");
  return head;
}

async function seedProject(startFrom: "research" | "script"): Promise<{ root: string; projectRoot: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-ref-lib-"));
  tempRoots.push(root);
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: `proj-${startFrom}`,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "runway",
    startFrom
  });
  return { root, projectRoot };
}

describe("references-library 统一收编、只读零写盘与 verify 豁免", () => {
  test("readReferencesIndexReadOnly 在索引缺失与损坏时严格零写盘（不创建 .cranefilm、不写 .bak）", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-ref-ro-"));
    tempRoots.push(root);

    // 1) .cranefilm 不存在：严格零写盘
    const missing = await readReferencesIndexReadOnly(root);
    expect(missing).toEqual({
      ok: true,
      exists: false,
      corrupt: false,
      schemaVersion: 1,
      updatedAt: null,
      items: []
    });
    await expect(fs.pathExists(path.join(root, ".cranefilm"))).resolves.toBe(false);

    // 2) JSON 损坏：返回 corrupt=true 且绝不写 .corrupt-*.bak
    const avwDir = path.join(root, ".cranefilm");
    await fs.ensureDir(avwDir);
    await fs.writeFile(path.join(avwDir, "references.json"), "{broken json", "utf8");
    const corrupt = await readReferencesIndexReadOnly(root);
    expect(corrupt.ok).toBe(false);
    expect(corrupt.corrupt).toBe(true);
    expect(corrupt.items).toEqual([]);
    const filesAfter = await fs.readdir(avwDir);
    expect(filesAfter).toEqual(["references.json"]);

    // 3) 兼容旧桌面端格式（仅 version: 1、无 kind/mimeType/sizeBytes）
    await fs.writeJson(path.join(avwDir, "references.json"), {
      version: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      items: [
        {
          id: "ref_legacy_1",
          fileName: "old.png",
          relativePath: "assets/library/references/old.png",
          mediaKind: "image",
          mime: "image/png",
          sha256: "a".repeat(64),
          dHash: "0000000000000000",
          width: 100,
          height: 80,
          bytes: 512,
          origin: "external",
          sourceNote: "旧条目",
          crops: [],
          usages: [],
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z"
        }
      ]
    });
    const loaded = await readReferencesIndexReadOnly(root);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.items).toHaveLength(1);
      expect(loaded.items[0]?.kind).toBe("image");
      expect(loaded.items[0]?.mimeType).toBe("image/png");
      expect(loaded.items[0]?.sizeBytes).toBe(512);
    }
  });

  test("图片与视频收编至 assets/library/references/、SHA-256 自动去重、不落盘源绝对路径", async () => {
    const { root, projectRoot } = await seedProject("script");
    const extDir = path.join(root, "external-inputs");
    await fs.ensureDir(extDir);
    const pngPath = path.join(extDir, "hero-concept.png");
    const mp4Path = path.join(extDir, "motion-ref.mp4");
    await fs.writeFile(pngPath, buildMinimalPng(320, 180));
    await fs.writeFile(mp4Path, buildMinimalMp4("mp42"));

    const imgRes = await importProjectReference(projectRoot, {
      source: pngPath,
      title: "主角雨夜氛围图",
      sourceNote: "侧逆光参考",
      sourcePlatform: "Midjourney",
      sourceModel: "MJ v8.2",
      sourcePrompt: "rainy alley silhouette --ar 16:9",
      sourceUrl: "https://example.invalid/ref/1",
      tags: ["雨夜", "角色"],
      batchNote: "概念一轮"
    });
    expect(imgRes.importedCount).toBe(1);
    expect(imgRes.deduplicatedCount).toBe(0);
    expect(imgRes.items[0]?.kind).toBe("image");
    expect(imgRes.items[0]?.record.relativePath).toMatch(/^assets\/library\/references\/hero-concept_[a-f0-9]{8}\.png$/u);
    expect(imgRes.items[0]?.record.width).toBe(320);
    expect(imgRes.items[0]?.record.height).toBe(180);

    // 重复导入同内容图片（改名）自动去重
    const pngDupPath = path.join(extDir, "hero-copy.png");
    await fs.copyFile(pngPath, pngDupPath);
    const imgDupRes = await importProjectReference(projectRoot, { source: pngDupPath });
    expect(imgDupRes.importedCount).toBe(0);
    expect(imgDupRes.deduplicatedCount).toBe(1);
    expect(imgDupRes.items[0]?.record.id).toBe(imgRes.items[0]?.record.id);

    // 视频收编与去重
    const vidRes = await importProjectReference(projectRoot, { source: mp4Path, sourceNote: "运镜参考" });
    expect(vidRes.importedCount).toBe(1);
    expect(vidRes.items[0]?.kind).toBe("video");
    expect(vidRes.items[0]?.record.relativePath).toMatch(/^assets\/library\/references\/motion-ref_[a-f0-9]{8}\.mp4$/u);

    const rawIndex = await fs.readFile(path.join(projectRoot, ".cranefilm", "references.json"), "utf8");
    expect(rawIndex).not.toContain(extDir);
    expect(rawIndex).not.toContain(pngPath);
    expect(rawIndex).not.toContain(mp4Path);

    // 拒绝非 http/https 来源网址
    await expect(
      importProjectReference(projectRoot, { source: pngPath, sourceUrl: "javascript:alert(1)" })
    ).rejects.toThrow(/http|https/iu);
  });

  test("文档收编双分支：Step 0 开启归入 SRC-xxxx 并同步索引；Step 0 关闭归入 DOC-xxxx 且均通过 verifyProject", async () => {
    // 1) Step 0 开启分支
    const researchProj = await seedProject("research");
    const extDoc1 = path.join(researchProj.root, "external-brief.md");
    const sampleAbsExample = ["C:", "temp", "sample.txt"].join("\\");
    await fs.writeFile(
      extDoc1,
      [
        "# 外部历史参考稿",
        "",
        `包含外部绝对路径示例 ${sampleAbsExample} 与未同步相对链接 [缺失链接](./does-not-exist.md)。`,
        "示例说明中还包含 token: demo_placeholder 和 cookie: session_placeholder。"
      ].join("\n"),
      "utf8"
    );

    const r1 = await importProjectReference(researchProj.projectRoot, {
      source: extDoc1,
      title: "历史器物考据",
      sourceNote: "服装形制参考",
      sourceUrl: "https://example.invalid/history-note",
      tags: ["历史", "服饰"]
    });
    expect(r1.importedCount).toBe(1);
    expect(r1.items[0]?.kind).toBe("document");
    expect(r1.items[0]?.storageBucket).toBe("research");
    expect(r1.items[0]?.record.sourceId).toBe("SRC-0001");
    expect(r1.items[0]?.record.relativePath).toBe("00_前期研究/_资料库/SRC-0001/raw/external-brief.md");

    // 重复导入同一文档自动去重
    const r1Dup = await importProjectReference(researchProj.projectRoot, { source: extDoc1 });
    expect(r1Dup.importedCount).toBe(0);
    expect(r1Dup.deduplicatedCount).toBe(1);
    expect(r1Dup.items[0]?.record.sourceId).toBe("SRC-0001");

    // 检查 01_资料索引.md 幂等只出现一条 SRC-0001，且无绝对路径泄露
    const researchIndex = await fs.readFile(path.join(researchProj.projectRoot, "00_前期研究", "01_资料索引.md"), "utf8");
    expect(researchIndex.match(/SRC-0001/g)?.length).toBe(1);
    expect(researchIndex).toContain("历史器物考据");
    expect(researchIndex).not.toContain(extDoc1);

    const srcMeta = await fs.readFile(
      path.join(researchProj.projectRoot, "00_前期研究", "_资料库", "SRC-0001", "metadata.json"),
      "utf8"
    );
    expect(srcMeta).not.toContain(extDoc1);

    // 跑 verifyProject 不被 raw/ 内外部文档的外链/敏感词误阻
    const verifyResResearch = await verifyProject({
      projectRoot: researchProj.projectRoot,
      ide: "codex",
      pack: "official-ai-video",
      step: 0
    });
    expect(verifyResResearch.issues).toEqual([]);
    expect(verifyResResearch.ok).toBe(true);

    // 2) Step 0 关闭分支
    const scriptProj = await seedProject("script");
    const extDoc2 = path.join(scriptProj.root, "world-lore.md");
    const sampleDocAbsExample = ["D:", "docs", "demo.md"].join("\\");
    await fs.writeFile(
      extDoc2,
      [
        "# 世界观外联参考",
        "",
        `含坏链 [不存在](./missing.md)、盘符示例 ${sampleDocAbsExample}、以及 token: sample_value。`
      ].join("\n"),
      "utf8"
    );

    const s1 = await importProjectReference(scriptProj.projectRoot, {
      source: extDoc2,
      title: "世界观设定参考",
      sourceNote: "背景地理参考",
      tags: ["世界观"]
    });
    expect(s1.importedCount).toBe(1);
    expect(s1.items[0]?.kind).toBe("document");
    expect(s1.items[0]?.storageBucket).toBe("docs");
    expect(s1.items[0]?.record.sourceId).toBe("DOC-0001");
    expect(s1.items[0]?.record.relativePath).toBe("assets/library/docs/DOC-0001/raw/world-lore.md");

    const docMetaRaw = await fs.readFile(
      path.join(scriptProj.projectRoot, "assets", "library", "docs", "DOC-0001", "metadata.json"),
      "utf8"
    );
    expect(docMetaRaw).not.toContain(extDoc2);
    expect(JSON.parse(docMetaRaw)).toMatchObject({
      docId: "DOC-0001",
      title: "世界观设定参考",
      relativePath: "assets/library/docs/DOC-0001/raw/world-lore.md"
    });

    // 同内容二次收编去重，不分配 DOC-0002
    const s1Dup = await importProjectReference(scriptProj.projectRoot, { source: extDoc2 });
    expect(s1Dup.deduplicatedCount).toBe(1);
    expect(s1Dup.items[0]?.record.sourceId).toBe("DOC-0001");
    await expect(fs.pathExists(path.join(scriptProj.projectRoot, "assets", "library", "docs", "DOC-0002"))).resolves.toBe(false);

    // 跑 verifyProject 不被 assets/library/docs/DOC-0001/raw/ 内外部文档误阻
    const verifyResScript = await verifyProject({
      projectRoot: scriptProj.projectRoot,
      ide: "codex",
      pack: "official-ai-video",
      step: 1
    });
    expect(
      verifyResScript.issues.filter((i) =>
        ["absolute-path-link", "broken-relative-link", "research-sensitive-auth-material"].includes(i.code)
      )
    ).toEqual([]);
  });

  test("安全守卫：拒绝符号链接源文件、拒绝项目库自我套娃、目录扫描跳过隐藏与软链", async () => {
    const { root, projectRoot } = await seedProject("script");
    const realFile = path.join(root, "real-note.md");
    await fs.writeFile(realFile, "# Real Note\n", "utf8");

    const linkFile = path.join(root, "link-note.md");
    let symlinkCreated = false;
    try {
      await fs.symlink(realFile, linkFile, "file");
      symlinkCreated = true;
    } catch {
      // 某些无开发模式权限环境不支持文件 symlink，改测目录 junction
    }
    if (symlinkCreated) {
      await expect(importProjectReference(projectRoot, { source: linkFile })).rejects.toThrow(/符号链接/u);
    }

    // 测试目录 junction 父段拒收（Windows 无需管理员权限即可建 junction）
    const extTargetDir = path.join(root, "ext-real-dir");
    await fs.ensureDir(extTargetDir);
    await fs.writeFile(path.join(extTargetDir, "inside.md"), "# Inside\n", "utf8");
    const junctionDir = path.join(root, "ext-junction-dir");
    await fs.symlink(extTargetDir, junctionDir, process.platform === "win32" ? "junction" : "dir");
    await expect(
      importProjectReference(projectRoot, { source: path.join(junctionDir, "inside.md") })
    ).rejects.toThrow(/符号链接/u);

    // 自我套娃拒收
    const first = await importProjectReference(projectRoot, { source: realFile });
    const archivedAbs = path.join(projectRoot, first.items[0]!.record.relativePath);
    await expect(importProjectReference(projectRoot, { source: archivedAbs })).rejects.toThrow(/套娃|已位于/u);

    // 单层目录扫描：跳过隐藏文件、子目录和不支持格式
    const batchDir = path.join(root, "batch-folder");
    await fs.ensureDir(path.join(batchDir, "nested"));
    await fs.writeFile(path.join(batchDir, ".hidden.md"), "# hidden\n", "utf8");
    await fs.writeFile(path.join(batchDir, "nested", "sub.md"), "# sub\n", "utf8");
    await fs.writeFile(path.join(batchDir, "photo.png"), buildMinimalPng(10, 10));
    await fs.writeFile(path.join(batchDir, "brief.txt"), "创意说明文本\n", "utf8");
    await fs.writeFile(path.join(batchDir, "skip.exe"), "bin", "utf8");

    const batchRes = await importProjectReference(projectRoot, { source: batchDir });
    expect(batchRes.importedCount).toBe(2);
    expect(batchRes.items.map((it) => it.kind).sort()).toEqual(["document", "image"]);
    expect(batchRes.skipped.some((s) => s.fileName === "skip.exe")).toBe(true);
  });

  test("research ingest 去重、元数据与 01_资料索引.md 同步，以及 inbox 扩展格式支持", async () => {
    const { root, projectRoot } = await seedProject("research");
    const docPath = path.join(root, "interview.md");
    await fs.writeFile(docPath, "# 采访实录\n真实口述内容\n", "utf8");

    const first = await ingestResearchSource({
      projectRoot,
      source: docPath,
      platform: "auto",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0,
      title: "口述采访实录",
      note: "人物方言参考",
      url: "https://example.invalid/interview",
      tags: ["方言", "人物"]
    });
    expect(first.deduplicated).toBe(false);
    expect(first.sourceId).toBe("SRC-0001");
    expect(first.indexUpdated).toBe(true);

    // 重复导入同文件 -> 直接复用 SRC-0001
    const dup = await ingestResearchSource({
      projectRoot,
      source: docPath,
      platform: "auto",
      runtime: "ide-inbox",
      withComments: false,
      commentLimit: 0
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.sourceId).toBe("SRC-0001");

    const card = await fs.readFile(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "source-card.md"), "utf8");
    expect(card).toContain("口述采访实录");
    expect(card).toContain("人物方言参考");
    expect(card).toContain("https://example.invalid/interview");

    // inbox 支持 .docx 和 .png
    const inboxRoot = path.join(projectRoot, "00_前期研究", "_inbox");
    await fs.ensureDir(inboxRoot);
    await fs.writeFile(path.join(inboxRoot, "outline.docx"), Buffer.from("PK\x03\x04fake-docx"));
    await fs.writeFile(path.join(inboxRoot, "mood.png"), buildMinimalPng(8, 8));
    const inboxRes = await ingestResearchInbox({ projectRoot });
    expect(inboxRes.ingested).toHaveLength(2);
    expect(inboxRes.skipped).toEqual([]);
  });

  test("CLI ref ingest --json 与 ref list --json 端到端通过", async () => {
    const cliRoot = path.resolve(__dirname, "..");
    const distEntry = path.join(cliRoot, "dist", "index.js");
    const { root, projectRoot } = await seedProject("script");
    const imgPath = path.join(root, "scene-ref.png");
    const docPath = path.join(root, "script-notes.md");
    await fs.writeFile(imgPath, buildMinimalPng(20, 20));
    await fs.writeFile(docPath, "# 剧本参考\n", "utf8");

    const ingestImg = await execFileAsync(process.execPath, [
      distEntry,
      "ref",
      "ingest",
      imgPath,
      "--project",
      projectRoot,
      "--title",
      "场景光照参考",
      "--platform",
      "Dreamina",
      "--model",
      "Seedream 4.0",
      "--tags",
      "光照,夜戏",
      "--json"
    ]);
    const parsedImg = JSON.parse(ingestImg.stdout) as { ok: boolean; importedCount: number; items: Array<{ kind: string }> };
    expect(parsedImg.ok).toBe(true);
    expect(parsedImg.importedCount).toBe(1);
    expect(parsedImg.items[0]?.kind).toBe("image");

    const ingestDoc = await execFileAsync(process.execPath, [
      distEntry,
      "ref",
      "ingest",
      docPath,
      "--project",
      projectRoot,
      "--title",
      "导演案头笔记",
      "--note",
      "情绪基调参考",
      "--json"
    ]);
    const parsedDoc = JSON.parse(ingestDoc.stdout) as {
      ok: boolean;
      importedCount: number;
      items: Array<{ kind: string; record: { sourceId?: string } }>;
    };
    expect(parsedDoc.ok).toBe(true);
    expect(parsedDoc.importedCount).toBe(1);
    expect(parsedDoc.items[0]?.kind).toBe("document");
    expect(parsedDoc.items[0]?.record.sourceId).toBe("DOC-0001");

    const listedAll = await execFileAsync(process.execPath, [
      distEntry,
      "ref",
      "list",
      "--project",
      projectRoot,
      "--json"
    ]);
    const parsedList = JSON.parse(listedAll.stdout) as {
      ok: boolean;
      totalCount: number;
      counts: { all: number; image: number; video: number; document: number };
    };
    expect(parsedList.ok).toBe(true);
    expect(parsedList.counts).toEqual({ all: 2, image: 1, video: 0, document: 1 });

    const listedDocs = await listProjectReferences(projectRoot, { kind: "document" });
    expect(listedDocs.totalCount).toBe(1);
    expect(listedDocs.items[0]?.sourceId).toBe("DOC-0001");
  });

  test("P1-5 & P1-6 & P2-3 回归：严格 URL 校验、写锁前阻断软链/缺失 projectRoot、失联重建保留元数据与跨桶去重计数准确", async () => {
    const { root, projectRoot } = await seedProject("script");

    // 1. P1-5: normalizeSafeReferenceUrl 拦截内嵌凭据、控制字符、超长与签名/令牌参数（含 search 与 hash），并返回规范化 URL
    const credUrl = ["https://", "alice", ":", "secret", "@example.com/ref.png"].join("");
    expect(() => normalizeSafeReferenceUrl(credUrl)).toThrow(/内嵌账号或密码/u);
    expect(() => normalizeSafeReferenceUrl("https://example.com/a\u0007b")).toThrow(/控制字符/u);
    expect(() => normalizeSafeReferenceUrl(`https://example.com/${"a".repeat(2005)}`)).toThrow(/长度上限/u);
    for (const badUrl of [
      "https://example.com/ref?sig=abc",
      "https://example.com/ref?expires=1899999999",
      "https://example.com/ref?policy=pol",
      "https://example.com/ref?credential=cred",
      "https://example.com/ref?credit_token=ct",
      "https://example.com/ref?session_id=sid",
      "https://example.com/ref?x-amz-credential=ak",
      "https://example.com/ref?x-oss-access-key-id=oss",
      "https://example.com/ref#access_token=ht"
    ]) {
      expect(() => normalizeSafeReferenceUrl(badUrl), `should reject ${badUrl}`).toThrow(/敏感签名或令牌/u);
    }
    expect(normalizeSafeReferenceUrl("https://example.com")).toBe("https://example.com/");

    // 2. P1-6: 写锁前拦截符号链接/缺失 projectRoot，绝不向目标创建 .cranefilm/
    const freshTarget = path.join(root, "fresh-non-avw-target");
    await fs.ensureDir(freshTarget);
    const linkProject = path.join(root, "link-project-root");
    await fs.symlink(freshTarget, linkProject, process.platform === "win32" ? "junction" : "dir");
    const samplePng = path.join(root, "p16-sample.png");
    await fs.writeFile(samplePng, buildMinimalPng(24, 24));

    await expect(importProjectReference(linkProject, { source: samplePng })).rejects.toThrow(/non-symlink directory/iu);
    expect(await fs.pathExists(path.join(freshTarget, ".cranefilm"))).toBe(false);

    const missingProject = path.join(root, "nonexistent-project");
    await expect(importProjectReference(missingProject, { source: samplePng })).rejects.toThrow(/does not exist/iu);
    expect(await fs.pathExists(missingProject)).toBe(false);

    // 3. P2-3 (a): 磁盘文件失联后重建，保留旧记录 createdAt/title/sourcePlatform/tags/usages/crops 并合并新元数据
    const firstImg = await importProjectReference(projectRoot, {
      source: samplePng,
      title: "初版概念图",
      sourcePlatform: "Midjourney",
      tags: ["雨夜", "初版"]
    });
    const imgId = firstImg.items[0]!.record.id;
    const origCreatedAt = firstImg.items[0]!.record.createdAt;
    const archivedImgAbs = path.join(projectRoot, firstImg.items[0]!.record.relativePath);
    // 模拟桌面端已写入 usages/crops
    const indexPath = path.join(projectRoot, ".cranefilm", "references.json");
    const idxData = (await fs.readJson(indexPath)) as { items: Array<Record<string, unknown>> };
    idxData.items[0]!.usages = [{ target: "shot-001" }];
    idxData.items[0]!.crops = [{ x: 0, y: 0, w: 10, h: 10 }];
    await fs.writeJson(indexPath, idxData, { spaces: 2 });
    // 删除磁盘文件制造失联
    await fs.remove(archivedImgAbs);

    const rebuiltImg = await importProjectReference(projectRoot, {
      source: samplePng,
      sourceNote: "失联后补传"
    });
    expect(rebuiltImg.importedCount).toBe(1);
    expect(rebuiltImg.items[0]?.record.id).toBe(imgId);
    expect(rebuiltImg.items[0]?.record.createdAt).toBe(origCreatedAt);
    expect(rebuiltImg.items[0]?.record.title).toBe("初版概念图");
    expect(rebuiltImg.items[0]?.record.sourcePlatform).toBe("Midjourney");
    expect(rebuiltImg.items[0]?.record.tags).toEqual(["雨夜", "初版"]);
    expect(rebuiltImg.items[0]?.record.usages).toEqual([{ target: "shot-001" }]);
    expect(rebuiltImg.items[0]?.record.crops).toEqual([{ x: 0, y: 0, w: 10, h: 10 }]);
    expect(rebuiltImg.items[0]?.record.sourceNote).toBe("失联后补传");
    expect(await fs.pathExists(archivedImgAbs)).toBe(true);

    // 4. P2-3 (b): 跨桶切换（Step 0 关 -> DOC-0001 -> 开启 Step 0 再导入同文档 -> 新建 SRC-0001）应准确计为新增而非去重
    const switchDoc = path.join(root, "cross-bucket.md");
    await fs.writeFile(switchDoc, "# 跨桶切换测试文档\n", "utf8");
    const inDocsBucket = await importProjectReference(projectRoot, {
      source: switchDoc,
      title: "跨桶考据"
    });
    expect(inDocsBucket.importedCount).toBe(1);
    expect(inDocsBucket.items[0]?.storageBucket).toBe("docs");
    expect(inDocsBucket.items[0]?.record.sourceId).toBe("DOC-0001");

    // 启用 Step 0 并补齐 Step 0 必需目录/文件
    const configPath = path.join(projectRoot, "project.config.yaml");
    const cfgRaw = await fs.readFile(configPath, "utf8");
    await fs.writeFile(
      configPath,
      cfgRaw.replace(/research_step:\s*\n\s*enabled:\s*false/u, "research_step:\n    enabled: true"),
      "utf8"
    );
    const step0Dir = path.join(projectRoot, "00_前期研究");
    await fs.ensureDir(step0Dir);
    for (const fileName of STEP0_FILES) {
      const target = path.join(step0Dir, fileName);
      if (!(await fs.pathExists(target))) {
        await fs.writeFile(
          target,
          fileName === "01_资料索引.md"
            ? "# 资料索引\n\n## 资料索引\n\n| 来源 ID | 来源类型 | 标题 | 作者/机构 | 平台 | 发布日期 | 采集日期 | 链接或相对路径 | 可信度 | 创作用途 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n"
            : `# ${fileName}\n`,
          "utf8"
        );
      }
    }

    const inResearchBucket = await importProjectReference(projectRoot, { source: switchDoc });
    expect(inResearchBucket.importedCount).toBe(1);
    expect(inResearchBucket.deduplicatedCount).toBe(0);
    expect(inResearchBucket.items[0]?.deduplicated).toBe(false);
    expect(inResearchBucket.items[0]?.storageBucket).toBe("research");
    expect(inResearchBucket.items[0]?.record.sourceId).toBe("SRC-0001");
    expect(inResearchBucket.items[0]?.record.title).toBe("跨桶考据");

    // 5. P2-3 (c): Step 0 关闭分支下文档磁盘文件失联后重建，同样保留旧记录 createdAt/title/sourcePlatform/tags/usages/crops
    const docRebuildProj = await seedProject("script");
    const lostDoc = path.join(docRebuildProj.root, "lost-doc.md");
    await fs.writeFile(lostDoc, "# 待重建参考文档\n", "utf8");
    const docFirst = await importProjectReference(docRebuildProj.projectRoot, {
      source: lostDoc,
      title: "原文档标题",
      sourcePlatform: "Wiki",
      tags: ["历史", "考据"]
    });
    const docOrigCreated = docFirst.items[0]!.record.createdAt;
    const docIdxPath = path.join(docRebuildProj.projectRoot, ".cranefilm", "references.json");
    const docIdx = (await fs.readJson(docIdxPath)) as { items: Array<Record<string, unknown>> };
    docIdx.items[0]!.usages = [{ target: "scene-001" }];
    docIdx.items[0]!.crops = [{ x: 1, y: 2, w: 3, h: 4 }];
    await fs.writeJson(docIdxPath, docIdx, { spaces: 2 });
    await fs.remove(path.join(docRebuildProj.projectRoot, docFirst.items[0]!.record.relativePath));

    const docRebuilt = await importProjectReference(docRebuildProj.projectRoot, {
      source: lostDoc,
      sourceNote: "文档补传"
    });
    expect(docRebuilt.importedCount).toBe(1);
    expect(docRebuilt.items[0]?.record.id).toBe(docFirst.items[0]!.record.id);
    expect(docRebuilt.items[0]?.record.createdAt).toBe(docOrigCreated);
    expect(docRebuilt.items[0]?.record.title).toBe("原文档标题");
    expect(docRebuilt.items[0]?.record.sourcePlatform).toBe("Wiki");
    expect(docRebuilt.items[0]?.record.tags).toEqual(["历史", "考据"]);
    expect(docRebuilt.items[0]?.record.usages).toEqual([{ target: "scene-001" }]);
    expect(docRebuilt.items[0]?.record.crops).toEqual([{ x: 1, y: 2, w: 3, h: 4 }]);
    expect(docRebuilt.items[0]?.record.sourceNote).toBe("文档补传");
  });

  test("I-07 回归：DOC-xxxx 文档去重更新元数据时同步刷新 metadata.json 且零绝对路径", async () => {
    const { root, projectRoot } = await seedProject("script");
    const extDoc = path.join(root, "atmosphere-note.md");
    await fs.writeFile(extDoc, "# 氛围参考笔记\n\n冷雨青瓦色调。\n", "utf8");

    const first = await importProjectReference(projectRoot, {
      source: extDoc,
      title: "初版氛围笔记",
      sourceNote: "初版备注",
      tags: ["初版"]
    });
    expect(first.importedCount).toBe(1);
    expect(first.items[0]?.record.sourceId).toBe("DOC-0001");

    const second = await importProjectReference(projectRoot, {
      source: extDoc,
      title: "定稿氛围笔记",
      sourceNote: "补充了雨夜光比说明",
      sourcePlatform: "导演手记",
      sourceModel: "人工整理",
      sourcePrompt: "雨夜青瓦低饱和电影光",
      sourceUrl: "https://example.invalid/notes/final",
      tags: ["雨夜", "光影"],
      batchNote: "二轮校准"
    });
    expect(second.importedCount).toBe(0);
    expect(second.deduplicatedCount).toBe(1);
    expect(second.items[0]?.record.sourceId).toBe("DOC-0001");

    const metaAbs = path.join(projectRoot, "assets", "library", "docs", "DOC-0001", "metadata.json");
    const metaRaw = await fs.readFile(metaAbs, "utf8");
    expect(metaRaw).not.toContain(root);
    expect(metaRaw).not.toContain(extDoc);

    const parsedMeta = JSON.parse(metaRaw) as Record<string, unknown>;
    expect(parsedMeta).toMatchObject({
      docId: "DOC-0001",
      title: "定稿氛围笔记",
      sourceNote: "补充了雨夜光比说明",
      sourcePlatform: "导演手记",
      sourceModel: "人工整理",
      sourcePrompt: "雨夜青瓦低饱和电影光",
      sourceUrl: "https://example.invalid/notes/final",
      tags: ["雨夜", "光影"],
      batchNote: "二轮校准",
      relativePath: "assets/library/docs/DOC-0001/raw/atmosphere-note.md"
    });
    expect(typeof parsedMeta.updatedAt).toBe("string");

    // 仅更新标题且未传入 tags 时保留已有 tags
    const titleOnly = await importProjectReference(projectRoot, {
      source: extDoc,
      title: "终稿氛围笔记"
    });
    expect(titleOnly.items[0]?.record.tags).toEqual(["雨夜", "光影"]);
    const metaAfterTitleOnly = (await fs.readJson(metaAbs)) as Record<string, unknown>;
    expect(metaAfterTitleOnly.title).toBe("终稿氛围笔记");
    expect(metaAfterTitleOnly.tags).toEqual(["雨夜", "光影"]);

    // P2-7 回归：显式传 tags: [] 清空标签时，同步删除 metadata.json 中残留的旧 tags 键（不留幽灵标签）
    const cleared = await importProjectReference(projectRoot, {
      source: extDoc,
      tags: []
    });
    expect(cleared.deduplicatedCount).toBe(1);
    expect(cleared.items[0]?.record.tags).toBeUndefined();
    const metaAfterClear = (await fs.readJson(metaAbs)) as Record<string, unknown>;
    expect("tags" in metaAfterClear).toBe(false);
    expect(metaAfterClear.tags).toBeUndefined();
    expect(metaAfterClear.title).toBe("终稿氛围笔记");
  });
});
