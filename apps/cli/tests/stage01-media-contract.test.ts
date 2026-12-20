import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { renderAutoBlock, renderManualBlock } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import {
  deriveProcessMediaDirectory,
  findExistingMediaFile,
  mediaFileStem,
  mediaOutputDirectory,
  mediaRecordPath,
  renderMediaRecord,
  type MediaIdentity,
  type MediaRecord
} from "../src/lib/media-records.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function writeFile(projectRoot: string, relPath: string, content: string): Promise<void> {
  const absolute = path.join(projectRoot, relPath);
  await fs.ensureDir(path.dirname(absolute));
  await fs.writeFile(absolute, content, "utf8");
}

async function createContentProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-stage01-media-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "content-tree-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "content-tree-project");
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

function storyboardContent(index: number): string {
  return [
    "# 分镜-" + String(index).padStart(2, "0") + "：第 " + index + " 段",
    "",
    "## 一、本段正文（画面与动作）",
    "",
    "- **人物与位置**：阿岚居中。",
    "",
    "## 二、关键帧",
    "",
    "#### 关键帧 01",
    "",
    "- 对应分镜：分镜 " + index,
    "",
    "- 关键时刻：停步抬头。",
    "",
    "- 稳定画面状态：阿岚站在雾塔门前。",
    "",
    "```text",
    "阿岚站在雾塔门前，冷调自然光。",
    "```",
    "",
    "## 三、视频提示词片段",
    "",
    "```text",
    "中景正面视角，主体在第 " + index + " 段停步抬头。",
    "```",
    ""
  ].join("\n");
}

async function seedContentScene(projectRoot: string): Promise<void> {
  await writeFile(
    projectRoot,
    "03_分镜与镜头/场-001/00_场总览.md",
    "# 场-001 场总览\n\n## 这一场讲什么\n\n雾塔门前。\n\n## 所属镜头组\n\n" +
      renderAutoBlock("场镜头组表", "| a |\n| --- |") +
      "\n"
  );
  await writeFile(
    projectRoot,
    "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
    "# 镜头组-001 镜头组总览\n\n## 这一组讲什么\n\n开场。\n\n## 所属镜头\n\n" +
      renderAutoBlock("组镜头表", "| a |\n| --- |") +
      "\n"
  );
  await writeFile(
    projectRoot,
    "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    [
      "# 镜头 001：雾塔门前",
      "",
      "- 观看顺序：1",
      "- 目标时长：15 秒",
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
      renderManualBlock("视频提示词前段", "整镜公共说明。"),
      "",
      renderAutoBlock("镜头段拼装", "（待拼装）"),
      "",
      renderManualBlock("视频提示词后段", "无配乐、无字幕。"),
      ""
    ].join("\n")
  );
  await writeFile(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", storyboardContent(1));
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  if (!(await fs.pathExists(dir))) return [];
  const found: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) found.push(...(await listFiles(path.join(dir, entry.name), rel)));
    else found.push(rel);
  }
  return found.sort();
}

describe("阶段一：04／05 D64 顶层发片总单与媒体目录隔离", () => {
  test("assemble 与 verify 只写顶层 04／05 发片总单，且镜头媒体目录与旧 _媒体 里的哨兵文件逐字节不变", async () => {
    const projectRoot = await createContentProject();
    await seedContentScene(projectRoot);

    const step4 = "04_关键帧生成/00_图片发片提示词总单.md";
    const step5 = "05_视频生成/00_视频发片提示词总单.md";

    // 在 D64 三级镜头媒体目录及旧 _媒体 子目录放哨兵：整理与校验都不得碰它。
    const sentinelBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x7f]);
    const sentinels = [
      "04_关键帧生成/场-001/镜头组-001/镜头-001/sentinel.bin",
      "05_视频生成/场-001/镜头组-001/镜头-001/sentinel.bin",
      "04_关键帧生成/场-001/镜头组-001/_媒体/sentinel.bin",
      "05_视频生成/场-001/镜头组-001/_媒体/sentinel.bin"
    ];
    for (const rel of sentinels) {
      await writeFile(projectRoot, rel, "");
      await fs.writeFile(path.join(projectRoot, rel), sentinelBytes);
    }

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.issues).toEqual([]);
    expect(await fs.pathExists(path.join(projectRoot, step4))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, step5))).toBe(true);
    // 旧平铺路径及逐镜执行文件不应再被写入。
    expect(await fs.pathExists(path.join(projectRoot, "04_图片提示词/镜头组-001/镜头-001-关键帧-01.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频提示词/镜头组-001/镜头-001.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "04_关键帧生成/场-001/镜头组-001/镜头-001-关键帧-01.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频生成/场-001/镜头组-001/镜头-001.md"))).toBe(false);

    for (const rel of sentinels) {
      expect(await fs.readFile(path.join(projectRoot, rel))).toEqual(sentinelBytes);
      expect(await listFiles(path.join(projectRoot, path.dirname(rel)))).toEqual(["sentinel.bin"]);
    }

    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.ok).toBe(true);
    for (const rel of sentinels) {
      expect(await fs.readFile(path.join(projectRoot, rel))).toEqual(sentinelBytes);
    }
  });
});

describe("阶段一：短标题改名不搬运已落盘媒体", () => {
  test("改短标题后仍按稳定编号定位旧文件，目录内容与文件名都不变", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "avw-stage01-rename-"));
    tempRoots.push(projectRoot);

    const identity: MediaIdentity = {
      category: "keyframe",
      objectId: "镜头-001",
      purpose: "关键帧-01",
      shortTitle: "清晨前的邀请",
      mediaDir: deriveProcessMediaDirectory({
        category: "keyframe",
        sceneDirectory: "场-001_云上早市",
        groupDirectory: "镜头组-001_清晨邀约",
        shotDirectory: "镜头-001_清晨前的邀请"
      })
    };
    const oldFileName = mediaFileStem(identity, 1, 1) + ".png";
    const mediaDirAbs = path.join(projectRoot, ...mediaOutputDirectory(identity).split("/"));
    const oldFileAbs = path.join(mediaDirAbs, oldFileName);
    await fs.outputFile(oldFileAbs, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const record: MediaRecord = {
      identity,
      displayName: "镜头 001 关键帧 01",
      source: "generated",
      currentSelection: oldFileName,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: oldFileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "accepted",
          selected: true,
          sha256: "a".repeat(64)
        }
      ],
      createdAt: "2026-10-24T00:00:00.000Z",
      updatedAt: "2026-10-24T00:00:00.000Z"
    };
    await writeFile(projectRoot, mediaRecordPath(identity), renderMediaRecord(record));

    const before = await listFiles(mediaDirAbs);
    const renamedIdentity: MediaIdentity = { ...identity, shortTitle: "翻牌后的远行" };

    expect(mediaOutputDirectory(renamedIdentity)).toBe(mediaOutputDirectory(identity));
    // 记录里保存了原始文件名，改名后凭稳定编号目录 + 原文件名仍能定位，不需要重命名文件。
    const located = await findExistingMediaFile(projectRoot, renamedIdentity, {
      version: 1,
      candidate: 1,
      fileName: oldFileName
    });
    expect(located).toBe(oldFileAbs);
    expect(await listFiles(mediaDirAbs)).toEqual(before);
    expect(await fs.pathExists(oldFileAbs)).toBe(true);

    const newTitleFileName = mediaFileStem(renamedIdentity, 1, 1) + ".png";
    expect(newTitleFileName).not.toBe(oldFileName);
    expect(await fs.pathExists(path.join(mediaDirAbs, newTitleFileName))).toBe(false);
  });
});
