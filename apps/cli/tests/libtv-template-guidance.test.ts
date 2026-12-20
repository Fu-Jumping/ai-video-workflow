import fs from "fs-extra";
import path from "node:path";
import { describe, expect, test } from "vitest";

const packsRoot = path.resolve(__dirname, "..", "..", "..", "packs", "official-ai-video", "templates");

describe("LibTV template guidance", () => {
  test("Step 4 template requires shot-001 keyframe ID format", async () => {
    const content = await fs.readFile(path.join(packsRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    expect(content).toContain("镜头编号必须写 `shot-001`");
    expect(content).toContain("invalid-keyframe-mapping");
  });

  test("Step 3 template requires relative paths for downstream files", async () => {
    const content = await fs.readFile(
      path.join(packsRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "00_镜头-NNN.md"),
      "utf8"
    );
    expect(content).toContain("04_关键帧生成/00_图片发片提示词总单.md");
    expect(content).toContain("05_视频生成/00_视频发片提示词总单.md");
    expect(content).toContain("相对路径");
  });

  test("Step 5 template includes a shot-specific negative constraint example", async () => {
    const content = await fs.readFile(path.join(packsRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(content).toContain("不得让本镜的");
    expect(content).toContain("必须按当前镜头改写为具体约束");
  });
});
