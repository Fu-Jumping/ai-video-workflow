import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { parseDispatchSheetSections } from "../src/lib/shot-graph.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("official example", () => {
  test("官方示例-云上早市 passes codex verification", async () => {
    const repoRoot = path.resolve(__dirname, "..", "..", "..");
    const sourceProjectRoot = path.join(repoRoot, "examples", "官方示例-云上早市");
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-official-example-"));
    tempRoots.push(tempRoot);
    const projectRoot = path.join(tempRoot, "官方示例-云上早市");
    await fs.copy(sourceProjectRoot, projectRoot, { filter: (filePath) => !filePath.includes(`${path.sep}.codex${path.sep}`) && !filePath.includes(`${path.sep}_views${path.sep}`) });
    await syncProject({ repoRoot, projectRoot, pack: "official-ai-video", ide: "codex" });

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result).toMatchObject({ ok: true, issues: [] });
    expect(result.warnings ?? []).toEqual([]);

    // D64 目录契约：旧目录不再存在，03_分镜与镜头 直接合并 内容/ 与 03_分镜脚本/。
    for (const retiredDir of ["03_分镜脚本", "04_图片提示词", "05_视频提示词", "内容"]) {
      expect(await fs.pathExists(path.join(projectRoot, retiredDir))).toBe(false);
    }

    // D64 Step 2：设定总表 + 类别/对象名单实体目录（无 _媒体/）。
    const step2Dir = path.join(projectRoot, "02_世界设定");
    expect(await fs.pathExists(path.join(step2Dir, "00_设定总表.md"))).toBe(true);
    expect(await fs.pathExists(path.join(step2Dir, "_媒体"))).toBe(false);
    expect(await fs.pathExists(path.join(step2Dir, "角色", "沈安", "00_沈安.md"))).toBe(true);
    expect(await fs.pathExists(path.join(step2Dir, "场景", "云上早市", "00_云上早市.md"))).toBe(true);

    const step3Dir = path.join(projectRoot, "03_分镜与镜头");
    expect((await fs.readdir(step3Dir)).sort()).toEqual(["00_镜头总表.md", "01_分镜总表.md", "场-001_云上早市"]);
    const shotOverview = await fs.readFile(path.join(step3Dir, "00_镜头总表.md"), "utf8");
    expect(shotOverview).toContain("00_镜头-001_清晨前的邀请.md");
    expect(shotOverview).toContain("00_镜头-002_云上早市的黑伞.md");
    expect(shotOverview).toContain("00_镜头-003_翻牌后的远行.md");

    const shot1Summary = await fs.readFile(
      path.join(step3Dir, "场-001_云上早市", "镜头组-001_清晨邀约", "镜头-001_清晨前的邀请", "00_镜头-001_清晨前的邀请.md"),
      "utf8"
    );
    expect(shot1Summary).toContain("<!-- avw:auto:start name=完整视频提示词预览 -->");

    // Step 5 发片提示词总单逐镜承接到 04 发片总单对应关键帧锚点。
    const step5Sections = await parseDispatchSheetSections(projectRoot, 5);
    expect(step5Sections.map((section) => section.shotId)).toEqual(["shot-001", "shot-002", "shot-003"]);
    for (const shotId of ["shot-001", "shot-002", "shot-003"]) {
      const section = step5Sections.find((item) => item.shotId === shotId);
      expect(section?.content).toContain(`../04_关键帧生成/00_图片发片提示词总单.md#${shotId}-keyframe-01`);
    }

    // Step 4 发片提示词总单逐关键帧包含必需小节与避免约束。
    const step4Sections = await parseDispatchSheetSections(projectRoot, 4);
    expect(step4Sections.map((section) => `${section.shotId}-${section.keyframeId}`)).toEqual([
      "shot-001-keyframe-01",
      "shot-002-keyframe-01",
      "shot-003-keyframe-01"
    ]);
    for (const section of step4Sections) {
      expect(section.content).toContain("快速导读");
      expect(section.content).toContain("中文完整版本");
      expect(section.content).toContain("可复制提示词");
      expect(section.content).toMatch(/避免[:：]/);
    }
  });
});
