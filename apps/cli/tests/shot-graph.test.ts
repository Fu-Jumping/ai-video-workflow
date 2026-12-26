import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  buildShotGraph,
  keyframeIdFromFileName,
  keyframeMappedSegment,
  linkedStepFiles,
  resolveProjectMarkdownLink,
  shotGroupDirectoryName,
  shotGroupIdFromPath,
  shotIdFromFileName,
  storyboardSegmentNumbers,
  videoPromptShotNumbers
} from "../src/lib/shot-graph.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function createGraphRoot(): Promise<string> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-shot-graph-"));
  tempRoots.push(projectRoot);
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "formatVersion: 1",
      'minAppVersion: "0.1.0"',
      "pack: official-ai-video",
      "ide: codex",
      "platforms:",
      "  image:",
      "    default: openai",
      "  video:",
      "    default: seedance",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true",
      "content:",
      "  format_version: 1"
    ].join("\n"),
    "utf8"
  );
  for (const step of ["03_分镜与镜头", "04_关键帧生成", "05_视频生成"]) {
    await fs.ensureDir(path.join(projectRoot, step));
  }
  return projectRoot;
}

async function writeMarkdown(projectRoot: string, relPath: string, content: string): Promise<void> {
  const filePath = path.join(projectRoot, ...relPath.split("/"));
  await fs.ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content, "utf8");
}

describe("shot graph parsing", () => {
  test("normalizes group, shot, keyframe, segment, and relative link identifiers", () => {
    expect(shotGroupIdFromPath("03_分镜与镜头/场-001/镜头组-1/镜头-7/00_镜头-7.md")).toBe("group-001");
    expect(shotGroupIdFromPath("03_分镜与镜头/shot-group-12/shot-7.md")).toBe("group-012");
    expect(shotGroupDirectoryName("group-9")).toBe("镜头组-009");
    expect(shotIdFromFileName("镜头-7-关键帧-01.md")).toBe("shot-007");
    expect(keyframeIdFromFileName("镜头-7-关键帧-2.md")).toBe("keyframe-02");
    expect(storyboardSegmentNumbers("### 分镜 1\n### 分镜 2\n### 分镜 4\n")).toEqual([1, 2, 4]);
    expect(storyboardSegmentNumbers("### 分镜 2\n### 分镜 1\n")).toEqual([2, 1]);
    expect(videoPromptShotNumbers("镜头1：全景\n镜头2: 近景\n镜头4：特写\n")).toEqual([1, 2, 4]);
    expect(videoPromptShotNumbers("镜头2：近景\n镜头1：全景\n")).toEqual([2, 1]);
    expect(keyframeMappedSegment("- 对应分镜：分镜 3\n")).toBe(3);
    expect(resolveProjectMarkdownLink("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md", "../../../../04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01"))
      .toBe("04_关键帧生成/00_图片发片提示词总单.md");
  });

  test("recursively builds a four-segment shot with multiple mid-shot keyframes", async () => {
    const projectRoot = await createGraphRoot();
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/00_场总览.md", "# 场-001 场总览\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md", "# 镜头组 001\n");
    await writeMarkdown(
      projectRoot,
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
      [
        "# 镜头 001",
        "- 观看顺序：1",
        "- 目标时长：15 秒",
        "[关键帧 01](../../../../04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01)",
        "[关键帧 02](../../../../04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-02)"
      ].join("\n")
    );
    for (const seg of ["01", "02", "03", "04"]) {
      await writeMarkdown(
        projectRoot,
        `03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-${seg}.md`,
        `# 分镜-${seg}：第 ${Number(seg)} 段\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：中景。\n`
      );
    }
    await writeMarkdown(
      projectRoot,
      "04_关键帧生成/00_图片发片提示词总单.md",
      [
        "# 图片发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=image scene=scene-001 group=group-001 shot=shot-001 keyframe=keyframe-01 -->",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 2",
        "- 关键时刻：动作中段",
        "<!-- avw:dispatch:end -->",
        "",
        "<!-- avw:dispatch:start kind=image scene=scene-001 group=group-001 shot=shot-001 keyframe=keyframe-02 -->",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 4",
        "- 关键时刻：动作收束",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n")
    );
    await writeMarkdown(
      projectRoot,
      "05_视频生成/00_视频发片提示词总单.md",
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "镜头1：全景。",
        "镜头2：中景。",
        "镜头3：近景。",
        "镜头4：特写。",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n")
    );

    const graph = await buildShotGraph(projectRoot);
    const shot = graph.shots[0];

    expect(graph.groups).toHaveLength(1);
    expect(graph.groups[0]).toEqual(expect.objectContaining({ id: "group-001", directoryName: "镜头组-001" }));
    expect(shot).toEqual(expect.objectContaining({ id: "shot-001", groupId: "group-001" }));
    expect(shot.storyboardSegments).toEqual([1, 2, 3, 4]);
    expect(shot.videoPromptShots).toEqual([1, 2, 3, 4]);
    expect(shot.imagePrompts.map((file) => file.keyframeId)).toEqual(["keyframe-01", "keyframe-02"]);
    expect(shot.imagePrompts.map((file) => file.relPath)).toEqual([
      "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
      "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-02"
    ]);
    expect(shot.imagePrompts.map((file) => keyframeMappedSegment(file.content))).toEqual([2, 4]);
    expect(shot.videoPrompt?.relPath).toBe("05_视频生成/00_视频发片提示词总单.md#shot-001");
    expect(linkedStepFiles(shot.storyboard!, 4)).toEqual([
      "04_关键帧生成/00_图片发片提示词总单.md"
    ]);
  });

  test("reports duplicate shot files, cross-group mismatches, and ungrouped files", async () => {
    const projectRoot = await createGraphRoot();
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/00_场总览.md", "# 场-001 场总览\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md", "# 镜头组 001\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-002/00_镜头组总览.md", "# 镜头组 002\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md", "# 镜头 001\n- 观看顺序：1\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", "# 分镜-01：a\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-002/镜头-001/00_镜头-001.md", "# 镜头 001\n- 观看顺序：2\n");
    await writeMarkdown(projectRoot, "03_分镜与镜头/场-001/镜头组-002/镜头-001/分镜-01.md", "# 分镜-01：b\n");
    await writeMarkdown(
      projectRoot,
      "04_关键帧生成/00_图片发片提示词总单.md",
      [
        "# 图片发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=image scene=scene-001 group=group-002 shot=shot-001 keyframe=keyframe-01 -->",
        "- 对应分镜：1",
        "<!-- avw:dispatch:end -->",
        "",
        "<!-- avw:dispatch:start kind=image shot=shot-002 keyframe=keyframe-01 -->",
        "- 对应分镜：1",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n")
    );

    const graph = await buildShotGraph(projectRoot);

    expect(graph.duplicateShotFiles).toEqual([
      expect.objectContaining({ shotId: "shot-001", step: 3 })
    ]);
    expect(graph.groupMismatches).toEqual([
      expect.objectContaining({ shotId: "shot-001", groupIds: ["scene-001/group-001", "scene-001/group-002"] })
    ]);
    expect(graph.ungroupedShotFiles).toEqual([
      expect.objectContaining({ shotId: "shot-002", relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01" })
    ]);
  });
});
