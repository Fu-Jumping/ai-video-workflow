import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree, checkContentConsistency } from "../src/lib/content-assemble.js";
import { renderAutoBlock, renderManualBlock } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { ingestMediaFiles } from "../src/lib/media-ingest.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function writeFile(projectRoot: string, relPath: string, content: string): Promise<void> {
  await fs.outputFile(path.join(projectRoot, relPath), content, "utf8");
}

async function createContentProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-stage02-preview-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "preview-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "preview-project");
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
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
  await writeFile(
    projectRoot,
    "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
    [
      "# 分镜-01：第 1 段",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **人物与位置**：阿岚居中。",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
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
      "中景正面视角，主体在第 1 段停步抬头。",
      "```",
      ""
    ].join("\n")
  );
}

const step4Path = "04_关键帧生成/00_图片发片提示词总单.md";
const step5Path = "05_视频生成/00_视频发片提示词总单.md";
const mediaDir = "04_关键帧生成/场-001/镜头组-001/镜头-001";

describe("阶段二：04／05 内嵌媒体预览", () => {
  test("无素材时生成纯文字占位，verify 与 content check 均通过且不产生图片链接", async () => {
    const projectRoot = await createContentProject();
    await seedContentScene(projectRoot);

    const assembled = await assembleContentTree(projectRoot);
    expect(assembled.ok).toBe(true);

    const step4 = await fs.readFile(path.join(projectRoot, step4Path), "utf8");
    const step5 = await fs.readFile(path.join(projectRoot, step5Path), "utf8");
    for (const content of [step4, step5]) {
      expect(content).toContain("#### 媒体预览");
      expect(content).toContain("暂无本地已下载素材");
      expect(content).not.toContain("![");
      expect(content).toContain("#### 可复制提示词");
    }
    expect(step4).toContain("#### 快速导读");
    expect(step5).toContain("#### 平台执行设置");

    expect((await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" })).ok).toBe(true);
    expect((await checkContentConsistency(projectRoot)).issues).toEqual([]);
  });

  test("导入素材后预览指向真实文件，二次整理幂等且镜头媒体目录哨兵逐字节不变", async () => {
    const projectRoot = await createContentProject();
    await seedContentScene(projectRoot);
    expect((await assembleContentTree(projectRoot)).ok).toBe(true);

    const sentinelPath = path.join(projectRoot, mediaDir, "sentinel.bin");
    await fs.outputFile(sentinelPath, Buffer.from([0, 1, 2, 255]));
    const before = await fs.readFile(sentinelPath);
    const source = path.join(projectRoot, "..", "external-keyframe.png");
    await fs.writeFile(
      source,
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("preview-image")])
    );

    const imported = await ingestMediaFiles({
      projectRoot,
      targets: ["镜头-001/关键帧-01"],
      files: [source]
    });
    expect(imported.items[0]!.relativePath).toContain(mediaDir + "/");

    const assembled = await assembleContentTree(projectRoot);
    expect(assembled.ok).toBe(true);
    const step4 = await fs.readFile(path.join(projectRoot, step4Path), "utf8");
    const previewLine = step4.split("\n").find((line) => line.startsWith("![关键帧预览]("));
    expect(previewLine).toBeDefined();
    const linkTarget = /!\[关键帧预览\]\(([^)]+)\)/u.exec(previewLine!)![1]!;
    expect(fs.existsSync(path.resolve(path.dirname(path.join(projectRoot, step4Path)), linkTarget))).toBe(true);

    expect((await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" })).ok).toBe(true);
    expect((await checkContentConsistency(projectRoot)).issues).toEqual([]);

    const second = await assembleContentTree(projectRoot);
    expect(second.ok).toBe(true);
    expect(second.changes.every((change) => change.kind === "unchanged")).toBe(true);
    expect(await fs.readFile(sentinelPath)).toEqual(before);
  });
});
