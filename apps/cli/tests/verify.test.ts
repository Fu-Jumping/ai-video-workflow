import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import { createProject } from "../src/lib/init.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import { REVISION_ANNOTATION_REL_PATH } from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";
import type { Ide, Platform } from "../src/lib/types.js";
import { verifyProject } from "../src/lib/verify.js";
import { createCachedTemplatePool } from "./helpers/cached-project-template.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "../../..");
const templatePool = createCachedTemplatePool("avw-verify-tpl-");

afterAll(async () => {
  await templatePool.disposeAll();
});

/**
 * 把这个测试项目改回「非内容树平铺模式」：删掉 project.config.yaml 里的 content 键，
 * 并移除 init 播种的发片提示词总单（避免总单被平铺扫描误当成单镜文件）。
 *
 * 内容树模式的等价覆盖在 content-tree.test.ts 与 example-verify.test.ts。
 */
async function dropContentFormatVersion(projectRoot: string): Promise<void> {
  const { parseYaml, stringifyYaml } = await import("../src/lib/yaml.js");
  const configPath = path.join(projectRoot, "project.config.yaml");
  const parsed = parseYaml<Record<string, unknown>>(await fs.readFile(configPath, "utf8"));
  delete parsed.content;
  await fs.writeFile(configPath, stringifyYaml(parsed), "utf8");
  await fs.remove(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"));
  await fs.remove(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"));
}

/**
 * 非内容树项目在 Step 3 组目录需要 `00_镜头组说明.md`。
 * D64 已退役 `packs/official-ai-video/templates/03_分镜脚本/镜头组说明.md`，夹具直接写入最小组说明。
 */
async function seedLegacyShotGroupDescription(projectRoot: string): Promise<void> {
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", shotGroupDir, "00_镜头组说明.md"),
    [
      "# 镜头组 001：测试组",
      "",
      "- 镜头组编号：group-001",
      "- 目标：测试项目校验契约。"
    ].join("\n"),
    "utf8"
  );
}

/** 建一个同步好的旧格式项目（见 dropContentFormatVersion）；按 (ide, videoPlatform) 缓存只读基准并克隆隔离副本。 */
async function createSyncedProject(root: string, ide: Ide, videoPlatform: Platform = "veo"): Promise<string> {
  const projectName = `${ide}-verify-project`;
  const projectRoot = path.join(root, projectName);
  await templatePool.clone(`${ide}:${videoPlatform}`, projectRoot, async (scratchRoot) => {
    await createProject({
      targetRoot: scratchRoot,
      projectName,
      pack: "official-ai-video",
      ide,
      imagePlatform: "openai",
      videoPlatform
    });
    const baseProjectRoot = path.join(scratchRoot, projectName);
    await syncProject({
      repoRoot,
      projectRoot: baseProjectRoot,
      ide,
      pack: "official-ai-video"
    });
    await dropContentFormatVersion(baseProjectRoot);
    await seedLegacyShotGroupDescription(baseProjectRoot);
    return baseProjectRoot;
  });
  return projectRoot;
}

const requiredRuntimeFileByIde: Record<Ide, string> = {
  codex: ".codex/agent-rules.md",
  cursor: ".cursor/rules/cranefilm.mdc",
  "claude-code": ".claude/commands/cranefilm.md",
  trae: ".trae/rules/cranefilm.md"
};

const shotGroupDir = "镜头组-001";
const storyboardRelPath = "03_分镜与镜头/镜头组-001/镜头-001.md";
const imagePromptRelPath = "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md";
const videoPromptRelPath = "05_视频生成/镜头组-001/镜头-001.md";

interface SeedShotContractOptions {
  storyboardAssets?: string[];
  imagePromptAssets?: string[];
  videoPromptAssets?: string[];
  includeVideoPrompt?: boolean;
  missingPlatformMarker?: boolean;
  platform?: Platform;
}

function formatAssets(assets: string[]): string {
  return assets.length > 0 ? assets.join("、") : "已通过关键帧";
}

async function seedShotContract(projectRoot: string, options: SeedShotContractOptions = {}): Promise<void> {
  const storyboardAssets = options.storyboardAssets ?? ["@测试角色三视图", "@测试场景图"];
  const imagePromptAssets = options.imagePromptAssets ?? storyboardAssets;
  const videoPromptAssets = options.videoPromptAssets ?? imagePromptAssets;
  const includeVideoPrompt = options.includeVideoPrompt ?? true;
  const platform = options.platform ?? "veo";
  const imageAssetsText = formatAssets(imagePromptAssets);
  const videoAssetsText = formatAssets(videoPromptAssets);

  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", shotGroupDir, "镜头-001.md"),
    [
      "# 镜头 001：雾塔门前",
      "",
      "## 镜头组与目标",
      "",
      "- 镜头组：group-001",
      "- 镜头编号：shot-001",
      "- 目标时长：15 秒",
      "",
      "## 分镜编排",
      "",
      "### 分镜 1",
      "",
      "主体站在雾塔门前，停顿后抬头。",
      "",
      "## 关键帧选择",
      "",
      "- 关键帧 01：对应分镜 1 的抬头前关键时刻。",
      "",
      "## 参考资产要求",
      "",
      `- 必带参考资产：${formatAssets(storyboardAssets)}`,
      "",
      "## 下游文件",
      "",
      "- 对应图片提示词：[镜头 001 关键帧 01](../../04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md)",
      "- 对应视频提示词：[镜头 001](../../05_视频生成/镜头组-001/镜头-001.md)"
    ].join("\n"),
    "utf8"
  );
  await fs.outputFile(
    path.join(projectRoot, "04_关键帧生成", shotGroupDir, "镜头-001-关键帧-01.md"),
    [
      "# 镜头 001 关键帧 01 图片提示词",
      "",
      "## 维护元信息",
      "",
      "- 镜头组：group-001",
      "- 镜头编号：shot-001",
      "- 对应分镜：分镜 1",
      "- 关键时刻：抬头前",
      `- 必带参考资产：${imageAssetsText}`,
      "",
      "## 快速导读",
      "",
      "- 画面内容：阿岚站在雾塔门前。",
      "",
      "## 中文完整版本",
      "",
      `${imageAssetsText}。阿岚站在雾塔门前。`,
      "",
      "## 可复制提示词",
      "",
      "```text",
      `${imageAssetsText}。阿岚站在雾塔门前。`,
      "避免：现代城市。",
      "```"
    ].join("\n"),
    "utf8"
  );
  if (!includeVideoPrompt) {
    return;
  }
  await fs.outputFile(
    path.join(projectRoot, "05_视频生成", shotGroupDir, "镜头-001.md"),
    [
      "# 镜头 001 视频提示词",
      "",
      "## 元信息",
      "",
      "- 镜头组：group-001",
      "- 镜头编号：shot-001",
      "- 目标时长：15 秒",
      "",
      "## 平台执行设置",
      "",
      `- 默认视频平台：${platform}`,
      ...(platform === "seedance" ? ["- 执行模型：Seedance 2.0", "- 参考模式：全能参考模式"] : []),
      "- 输入方式：参考素材 + 文本提示词",
      "- 目标时长：15 秒",
      "- 画幅：继承项目目标画幅",
      `- 参考素材：${videoAssetsText}`,
      ...(options.missingPlatformMarker ? [] : ["- 素材上传顺序：先语义参考素材，再关键帧"]),
      "- 负面约束：见文末负面约束",
      "",
      "## 参考素材映射",
      "",
      `- 主体与场景：${videoAssetsText}`,
      "- 关键帧：镜头-001-关键帧-01.md",
      "",
      "## 可复制提示词",
      "",
      "```text",
      `把 ${videoAssetsText} 中的主体与空间绑定为视频参考。`,
      "",
      "生成阿岚在雾塔门前停顿后抬头的视频。",
      "",
      "镜头1：中景正面视角，镜头缓慢推进，阿岚停顿后抬头，雾气轻微流动，伴随风声和衣料摩擦声。",
      "",
      "写实电影画风，冷调自然光，保留环境声和动作声，无配乐、无字幕。",
      "```",
      "",
      "## 负面约束",
      "",
      "- 不得加入配乐或字幕。"
    ].join("\n"),
    "utf8"
  );
}

async function seedSegmentContract(projectRoot: string, segmentCount: number, keyframeSegments: number[]): Promise<void> {
  const assets = ["@测试角色三视图", "@测试场景图"];
  await seedShotContract(projectRoot, {
    storyboardAssets: assets,
    imagePromptAssets: assets,
    videoPromptAssets: assets
  });

  const storyboard = [
    "# 镜头 001：多分镜测试",
    "",
    "## 镜头组与目标",
    "",
    "- 镜头组：group-001",
    "- 镜头编号：shot-001",
    "- 目标时长：15 秒",
    "",
    "## 分镜编排",
    "",
    ...Array.from({ length: segmentCount }, (_, index) => `### 分镜 ${index + 1}\n\n分镜 ${index + 1} 的可见动作。\n`),
    "## 关键帧选择",
    "",
    ...keyframeSegments.map((segment, index) => `- 关键帧 ${String(index + 1).padStart(2, "0")}：对应分镜 ${segment} 的关键时刻。`),
    "",
    "## 参考资产要求",
    "",
    `- 必带参考资产：${formatAssets(assets)}`,
    "",
    "## 下游文件",
    "",
    ...keyframeSegments.map((_, index) => {
      const number = String(index + 1).padStart(2, "0");
      return `- 对应图片提示词：[关键帧 ${number}](../../04_关键帧生成/镜头组-001/镜头-001-关键帧-${number}.md)`;
    }),
    "- 对应视频提示词：[镜头 001](../../05_视频生成/镜头组-001/镜头-001.md)"
  ].join("\n");
  await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", shotGroupDir, "镜头-001.md"), storyboard, "utf8");

  const keyframeTemplate = await fs.readFile(path.join(projectRoot, "04_关键帧生成", shotGroupDir, "镜头-001-关键帧-01.md"), "utf8");
  for (const [index, segment] of keyframeSegments.entries()) {
    const number = String(index + 1).padStart(2, "0");
    const content = keyframeTemplate
      .replaceAll("关键帧 01", `关键帧 ${number}`)
      .replace("对应分镜：分镜 1", `对应分镜：分镜 ${segment}`)
      .replace("关键时刻：抬头前", `关键时刻：分镜 ${segment} 中段`);
    await fs.writeFile(path.join(projectRoot, "04_关键帧生成", shotGroupDir, `镜头-001-关键帧-${number}.md`), content, "utf8");
  }

  const videoPath = path.join(projectRoot, "05_视频生成", shotGroupDir, "镜头-001.md");
  const videoPrompt = await fs.readFile(videoPath, "utf8");
  const shotSections = Array.from(
    { length: segmentCount },
    (_, index) => `镜头${index + 1}：中景正面视角，镜头平稳推进，主体完成分镜 ${index + 1} 动作，环境连续变化，伴随风声和动作声。`
  ).join("\n");
  await fs.writeFile(videoPath, videoPrompt.replace(/^镜头1：.*$/m, shotSections), "utf8");
}

function step5PlatformExecutionSettings(platform = "veo"): string[] {
  return [
    "## 平台执行设置",
    "",
    `- 默认视频平台：${platform}`,
    "- 输入方式：参考素材 + 文本提示词",
    "- 目标时长：15 秒",
    "- 画幅：继承项目目标画幅",
    "- 参考素材：已通过关键帧",
    "- 素材上传顺序：先语义参考素材，再关键帧",
    "- 负面约束：见文末负面约束",
    ""
  ];
}

async function writeStep4File(projectRoot: string, content: string): Promise<void> {
  await fs.ensureDir(path.join(projectRoot, "04_关键帧生成"));
  await fs.writeFile(path.join(projectRoot, "04_关键帧生成", "shot-01.md"), content, "utf8");
}

async function writeMidjourneyConfig(projectRoot: string): Promise<void> {
  await fs.ensureDir(projectRoot);
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "pack: official-ai-video",
      "ide: codex",
      "platforms:",
      "  image:",
      "    default: midjourney",
      "  video:",
      "    default: seedance",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true"
    ].join("\n"),
    "utf8"
  );
}

const validMidjourneyStep4 = [
  "# Shot 01",
  "",
  "## 元信息",
  "- 镜头组：group-001",
  "- 镜头编号：shot-001",
  "- 对应分镜：分镜 1",
  "",
  "## 快速导读",
  "- 画面内容：古代将领立于城头。",
  "",
  "## 中文完整版本",
  "",
  "参考 @将军三视图、@城墙场景图。",
  "",
  "一位身披玄色甲胄的古代中国将领，站立在黄昏的城墙之上，右手按剑，望向远方的平原。前中景为将领与城垛，背景为渐暗的天际线与远处群山。主光来自西侧残阳，铠甲反光与城砖阴影对比强烈，空气中有薄雾。将领面容沉静，胡须随风微动，肩甲与胸甲有旧痕和磨损，城砖缝隙中可见青苔。整体采用暗调留白、写实电影感构图，强调孤独与肃穆，避免使用现代物件、避免现代服饰。",
  "",
  "避免：",
  "",
  "## 可复制提示词",
  "",
      "epic ultra-wide cinematic shot, only one ancient Chinese general in dark armor, weathered face with a long black beard, standing on the city wall at dusk, right hand resting on a sword, looking toward the distant plain, city battlements in the foreground, darkening skyline and distant mountains in the background, dim overcast daylight with warm low sun from the west, chiaroscuro on the armor, muted earth tones with a single rust-red accent, somber and solemn mood, dramatic wide-angle composition, photorealistic film still, shot on 65mm film, anamorphic lens, extreme detail --ar 21:9 --style raw --v 8.2",
  "",
  "避免：modern objects, modern clothing",
  "",
  "## 平台执行参数",
  "- 平台：midjourney",
  "- 版本：--v 8.2",
  "- 画幅：--ar 21:9",
  "- 风格方向：实拍电影感（默认，项目可按画面风格切换为插画/水墨/像素等）",
  "- 风格参数：--style raw",
  "- stylize：默认 100（如写实不足可 50~100）",
  "- 参考资产上传：执行时上传 @将军三视图 与 @城墙场景图（图生图，或 --oref 锁形象），不写死 URL",
  "- 负面约束执行：正向描述优先，--no 仅单词级"
].join("\n")

async function writeGptImage2Config(projectRoot: string): Promise<void> {
  await fs.ensureDir(projectRoot);
  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "pack: official-ai-video",
      "ide: codex",
      "platforms:",
      "  image:",
      "    default: gpt-image-2",
      "  video:",
      "    default: seedance",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true"
    ].join("\n"),
    "utf8"
  );
}

const validGptImage2Step4 = [
  "# Shot 01",
  "",
  "## 元信息",
  "- 镜头组：group-001",
  "- 镜头编号：shot-001",
  "- 对应分镜：分镜 1",
  "",
  "## 快速导读",
  "- 画面内容：古代将领立于城头。",
  "",
  "## 中文完整版本",
  "",
  "参考 @将军三视图、@城墙场景图。",
  "",
  "一位身披玄色甲胄的古代中国将领，站立在黄昏的城墙之上，右手按剑，望向远方的平原。整体采用暗调留白、写实电影感构图，强调孤独与肃穆，避免使用现代物件、避免现代服饰。",
  "",
  "避免：",
  "",
  "## 可复制提示词",
  "",
  "参考 @将军三视图、@城墙场景图。一位身披玄色甲胄的古代中国将领，站立在黄昏的城墙之上，右手按剑，望向远方的平原。保持写实电影感，避免现代物件与现代服饰。",
  "",
  "避免：现代物件、现代服饰",
  "",
  "## 平台执行参数",
  "- 平台：gpt-image-2",
  "- 显示名：GPT Image 2（LibTV）",
  "- LibTV 模型：lib-image-2",
  "- 出图质量：medium",
  "- 清晰度：2K",
  "- 比例：21:9",
  "- 风格模板：默认不做"
].join("\n")

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("verifyProject", () => {
  test("reports a missing project root as a direct issue", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-missing-project-root-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "missing");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "missing-project-root",
        path: projectRoot
      })
    ]);
  });

  test("reports a file project root as a direct issue", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-file-project-root-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "project.md");
    await fs.writeFile(projectRoot, "# Not a directory\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "project-root-not-directory",
        path: projectRoot
      })
    ]);
  });

  test("reports invalid project config YAML without throwing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-invalid-yaml-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "project.config.yaml"), "pack: [unterminated\n", "utf8");

    const result = await verifyProject({
      projectRoot: root,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-project-config-yaml",
          path: "project.config.yaml"
        })
      ])
    );
  });

  test("reports invalid project config enum and type values", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-invalid-config-values-"));
    tempRoots.push(root);
    await fs.writeFile(
      path.join(root, "project.config.yaml"),
      [
        "pack: unofficial-pack",
        "ide: not-an-ide",
        "platforms:",
        "  image:",
        "    default: open-ai",
        "  video:",
        "    default: not-video",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: yes"
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({
      projectRoot: root,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-project-config", path: "project.config.yaml" })
      ])
    );
  });

  test("reports nested cranefilm projects", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-nested-project-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.ensureDir(path.join(projectRoot, "01_概念策划", "child"));
    await fs.writeFile(path.join(projectRoot, "01_概念策划", "child", "project.config.yaml"), "pack: official-ai-video\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "nested-project",
          path: "01_概念策划/child/project.config.yaml"
        })
      ])
    );
  });

  test("does not require Step 0 for legacy configs without research_step", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-legacy-no-step0-"));
    tempRoots.push(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "  video:",
        "    default: runway",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true"
      ].join("\n"),
      "utf8"
    );
    for (const dir of ["01_概念策划", "02_世界设定", "03_分镜与镜头", "04_关键帧生成", "05_视频生成", "06_执行计划"]) {
      await fs.ensureDir(path.join(projectRoot, dir));
    }
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "00_执行计划.md"), "# 计划\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "01_图片执行计划.md"), "# 图片\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "02_视频执行计划.md"), "# 视频\n", "utf8");
    await syncProject({
      repoRoot,
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.issues).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing-step0-file" })]));
  });

  test("reports missing Step 0 template files when research mode is enabled", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-missing-step0-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.remove(path.join(projectRoot, "00_前期研究", "04_创作简报.md"));

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-step0-file",
          path: "00_前期研究/04_创作简报.md"
        })
      ])
    );
  });

  test("reports invalid research source ID directories", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-invalid-source-id-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", "source-one"));

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-research-source-id",
          path: "00_前期研究/_资料库/source-one"
        })
      ])
    );
  });

  test("reports possible auth material in research text files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-sensitive-research-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    const sourceRoot = path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001");
    await fs.ensureDir(sourceRoot);
    await fs.writeFile(path.join(sourceRoot, "source-card.md"), "# Source\n\naccess_token: should-not-be-saved\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "research-sensitive-auth-material",
          path: "00_前期研究/_资料库/SRC-0001/source-card.md"
        })
      ])
    );
  });

  test("U-004: detects standard JSON auth keys while exempting generated .libtv state and benign script prose", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-sensitive-json-u004-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "auth-compact.json"),
      JSON.stringify({ access_token: "tok-123", cookie: "sid=abc" }),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "auth-pretty.json"),
      JSON.stringify({ authorization: "Bearer xyz", session_id: "sess-1" }, null, 2),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "secret-leak.json"),
      JSON.stringify({ secret: "s3cr3t", password: "pw" }),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ".libtv", "credentials.json"),
      JSON.stringify({ access_token: "leaked-libtv-cred" }),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "contact-note.md"),
      "# 备注\n\n作者手机号: 13800138000\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "formatted-auth.md"),
      "# 备注\n\n- **token**: leaked-bold\n- `cookie`: sid=999\n",
      "utf8"
    );
    // CLI 生成的 3 份 .libtv 状态文件（含 anchors[].token = "@阿岚三视图"）不应误报
    await fs.outputFile(
      path.join(projectRoot, ".libtv", "state.json"),
      JSON.stringify(
        {
          version: 1,
          projectUuid: "canvas-001",
          anchors: [{ token: "@阿岚三视图", name: "阿岚", kind: "character-triview", nodeId: "n1", fileSha256: "a".repeat(64), uploadedAt: "2026-01-01T00:00:00.000Z" }],
          keyframes: [],
          videos: [],
          updatedAt: "2026-01-01T00:00:00.000Z"
        },
        null,
        2
      ),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ".libtv", "project.json"),
      JSON.stringify({ projectUuid: "canvas-001" }),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ".libtv", "order-contracts.json"),
      JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", contracts: {} }),
      "utf8"
    );
    // 剧本 Markdown 中的正常叙事 "Secret: ..." 不应误报
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "剧本.md"),
      "# 剧本\n\n## 第 1 场\n\n- Secret: she hid the brass key under the floorboards.\n",
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });
    const authPaths = result.issues
      .filter((item) => item.code === "research-sensitive-auth-material")
      .map((item) => item.path);

    expect(authPaths).toContain("01_概念策划/auth-compact.json");
    expect(authPaths).toContain("01_概念策划/auth-pretty.json");
    expect(authPaths).toContain("02_世界设定/secret-leak.json");
    expect(authPaths).toContain(".libtv/credentials.json");
    expect(authPaths).toContain("00_前期研究/_资料库/SRC-0001/contact-note.md");
    expect(authPaths).toContain("00_前期研究/_资料库/SRC-0001/formatted-auth.md");
    expect(authPaths).not.toContain(".libtv/state.json");
    expect(authPaths).not.toContain(".libtv/project.json");
    expect(authPaths).not.toContain(".libtv/order-contracts.json");
    expect(authPaths).not.toContain("01_概念策划/剧本.md");
  });

  test("requires main character tri-view and special scene reference assets", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-reference-assets-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    const charPath = path.join(projectRoot, "02_世界设定", "角色", "阿岚", "00_阿岚.md");
    const scenePath = path.join(projectRoot, "02_世界设定", "场景", "雾塔", "00_雾塔.md");
    await fs.outputFile(charPath, "# 阿岚\n\n- 主角色：是\n- 三视图引用：\n", "utf8");
    await fs.outputFile(scenePath, "# 雾塔\n\n- 需要场景图：是\n- 场景图引用：\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-character-triview", path: "02_世界设定/角色/阿岚/00_阿岚.md" }),
        expect.objectContaining({ code: "missing-scene-reference-image", path: "02_世界设定/场景/雾塔/00_雾塔.md" })
      ])
    );
  });

  test("does not treat yes-no placeholders as selected reference asset requirements", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-reference-placeholders-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "角色一", "00_角色一.md"),
      "# 角色一\n\n- 主角色：是 / 否\n- 三视图引用：@角色名三视图\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "场景", "场景一", "00_场景一.md"),
      "# 场景一\n\n- 需要场景图：是 / 否\n- 场景图引用：@场景名场景图\n",
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-character-triview" }),
        expect.objectContaining({ code: "missing-scene-reference-image" })
      ])
    );
  });

  test("flags downstream reference assets that Step 2 does not declare after a rename", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-undeclared-asset-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "驿卒阿远", "00_驿卒阿远.md"),
      "# 驿卒阿远\n\n- 主角色：是\n- 三视图引用：@驿卒阿远三视图\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", shotGroupDir, "镜头-001.md"),
      [
        "# 镜头 001",
        "",
        "## 镜头组与目标",
        "",
        "- 镜头组：group-001",
        "- 镜头编号：shot-001",
        "- 目标时长：15 秒",
        "",
        "## 分镜编排",
        "",
        "### 分镜 1",
        "",
        "主体停步抬头。",
        "",
        "## 关键帧选择",
        "",
        "- 关键帧 01：对应分镜 1 的时刻。",
        "",
        "## 参考资产要求",
        "",
        "- 必带参考资产：@驿卒三视图"
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "undeclared-reference-asset",
          path: "03_分镜与镜头/镜头组-001/镜头-001.md",
          message: expect.stringContaining("主角色：是")
        })
      ])
    );
  });

test("accepts a custom pack name in project.config.yaml", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-custom-pack-config-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "custom-pack-proj");
    await fs.ensureDir(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "pack: my-custom-pack",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "  video:",
        "    default: veo",
        "workflow:",
        "  research_step:",
        "    enabled: false",
        "  enhanced_flow:",
        "    enabled: true"
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-project-config" })
      ])
    );
  });

  test("requires Step 4 prompts to carry storyboard reference assets", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-reference-trace-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "角色", "阿岚", "00_阿岚.md"), "# 阿岚\n\n- 主角色：是\n- 三视图引用：@阿岚三视图\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "场景", "雾塔", "00_雾塔.md"), "# 雾塔\n\n- 需要场景图：是\n- 场景图引用：@雾塔场景图\n", "utf8");
    await seedShotContract(projectRoot, {
      storyboardAssets: ["@阿岚三视图", "@雾塔场景图"],
      imagePromptAssets: [],
      includeVideoPrompt: false
    });

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step4-reference-asset", path: imagePromptRelPath })
      ])
    );
  });

  test("requires Step 5 prompts to carry Step 4 character and scene reference assets", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-reference-video-trace-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "角色", "阿岚", "00_阿岚.md"), "# 阿岚\n\n- 主角色：是\n- 三视图引用：@阿岚三视图\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "场景", "雾塔", "00_雾塔.md"), "# 雾塔\n\n- 需要场景图：是\n- 场景图引用：@雾塔场景图\n", "utf8");
    await seedShotContract(projectRoot, {
      storyboardAssets: ["@阿岚三视图", "@雾塔场景图"],
      imagePromptAssets: ["@阿岚三视图", "@雾塔场景图"],
      videoPromptAssets: [],
      includeVideoPrompt: true
    });

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step5-reference-asset", path: videoPromptRelPath })
      ])
    );
  });

  test("accepts Step 5 prompts that carry Step 4 character and scene reference assets", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-reference-video-pass-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "角色", "阿岚", "00_阿岚.md"), "# 阿岚\n\n- 主角色：是\n- 三视图引用：@阿岚三视图\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "场景", "雾塔", "00_雾塔.md"), "# 雾塔\n\n- 需要场景图：是\n- 场景图引用：@雾塔场景图\n", "utf8");
    await seedShotContract(projectRoot, {
      storyboardAssets: ["@阿岚三视图", "@雾塔场景图"],
      imagePromptAssets: ["@阿岚三视图", "@雾塔场景图"],
      videoPromptAssets: ["@阿岚三视图", "@雾塔场景图"],
      includeVideoPrompt: true
    });

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result).toEqual({ ok: true, issues: [] });
  });

  test("requires Step 5 prompts to declare platform execution settings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-video-platform-settings-missing-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedShotContract(projectRoot, { missingPlatformMarker: true });

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-step5-platform-execution-setting",
          path: videoPromptRelPath,
          message: expect.stringContaining("素材上传顺序")
        })
      ])
    );
  });

  test("accepts Step 5 prompts with platform execution settings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-video-platform-settings-pass-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedShotContract(projectRoot);

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result).toEqual({ ok: true, issues: [] });
  });

  test("accepts four storyboard segments with multiple keyframes including a mid-shot moment", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-four-segment-shot-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedSegmentContract(projectRoot, 4, [2, 4]);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result).toMatchObject({ ok: true, issues: [] });
  });

  test("accepts six storyboard segments, the product limit", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-six-segment-shot-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedSegmentContract(projectRoot, 6, [2, 6]);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result).toMatchObject({ ok: true, issues: [] });
  });

  test("rejects a seventh storyboard segment", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-seven-segment-shot-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedSegmentContract(projectRoot, 7, [3]);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-storyboard-segment-count", path: storyboardRelPath })])
    );
  });

  test("rejects more keyframes than the shot has storyboard segments", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-keyframes-over-segments-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedSegmentContract(projectRoot, 2, [1, 1, 2]);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-keyframe-mapping" })])
    );
  });

  test("accepts one keyframe per storyboard segment up to the shot segment count", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-keyframes-equal-segments-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedSegmentContract(projectRoot, 2, [1, 2]);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result).toMatchObject({ ok: true, issues: [] });
  });

  test("rejects a keyframe that points at a storyboard segment the shot does not have", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-keyframe-unmapped-segment-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedSegmentContract(projectRoot, 2, [1, 3]);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-keyframe-mapping" })])
    );
  });

  test.each([
    ["music", "无字幕"],
    ["subtitles", "无配乐"]
  ])("rejects Step 5 prompts missing the default no-%s constraint", async (_label, replacement) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-no-audio-constraint-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedShotContract(projectRoot);
    const videoPath = path.join(projectRoot, "05_视频生成", shotGroupDir, "镜头-001.md");
    const content = await fs.readFile(videoPath, "utf8");
    await fs.writeFile(videoPath, content.replace("无配乐、无字幕", replacement), "utf8");
    // 被替换掉的那个词才是缺失项：音乐用例缺「无配乐」，字幕用例缺「无字幕」。
    const missingWord = replacement === "无字幕" ? "无配乐" : "无字幕";

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-step5-contract",
          path: videoPromptRelPath,
          message: expect.stringContaining(missingWord)
        })
      ])
    );
  });

  test("preserves environment sound and dialogue without requiring music", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-dialogue-sound-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await seedShotContract(projectRoot);
    const videoPath = path.join(projectRoot, "05_视频生成", shotGroupDir, "镜头-001.md");
    const content = await fs.readFile(videoPath, "utf8");
    await fs.writeFile(videoPath, content.replace("伴随风声和衣料摩擦声。", "伴随风声、衣料摩擦声和台词：‘停下！’。"), "utf8");

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result).toEqual({ ok: true, issues: [] });
  });

  test("accepts Seedance 2.0 full-reference execution settings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-seedance-contract-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex", "seedance");
    await seedShotContract(projectRoot, { platform: "seedance" });

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });

    expect(result).toEqual({ ok: true, issues: [] });
  });

  test.each<Ide>(["codex", "cursor", "claude-code", "trae"])("passes IDE runtime verification for synced %s projects", async (ide) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-verify-runtime-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, ide);

    const result = await verifyProject({
      projectRoot,
      ide,
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(true);
  });

  test.each<Ide>(["codex", "cursor", "claude-code", "trae"])("reports missing IDE runtime files for %s", async (ide) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-missing-runtime-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, ide);
    const missingPath = requiredRuntimeFileByIde[ide];
    await fs.remove(path.join(projectRoot, missingPath));

    const result = await verifyProject({
      projectRoot,
      ide,
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-ide-runtime",
          path: missingPath
        })
      ])
    );
  });

  test("reports a missing shared agent entry", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-missing-shared-entry-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    await fs.remove(path.join(projectRoot, "AGENTS.md"));

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-shared-agent-entry",
          path: "AGENTS.md"
        })
      ])
    );
  });

  test("reports custom AGENTS as a merge task when Cherry host surfaces exist", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-agents-merge-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.writeFile(path.join(projectRoot, "AGENTS.md"), "# Custom Agents\n\nRead SOUL.md first.\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "SOUL.md"), "# Soul\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "USER.md"), "# User\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, "memory"));

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "shared-agent-entry-needs-merge",
          path: "AGENTS.md"
        })
      ])
    );
  });

  test("accepts custom AGENTS after the cranefilm merge block is added", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-agents-merged-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.writeFile(
      path.join(projectRoot, "AGENTS.md"),
      [
        "# Custom Agents",
        "",
        "Read `SOUL.md` and `USER.md` for Cherry Studio host context.",
        "",
        "## cranefilm",
        "",
        "标记：cranefilm 共享智能体入口。",
        "",
        "- 修改文件前读取 `文档/智能体工作区/入口说明.md`。",
        "- 将 `project-step-files` 作为事实源。"
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(true);
  });

  test("reports a missing shared agent doc", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-missing-shared-doc-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "cursor");
    await fs.remove(path.join(projectRoot, "文档", "智能体工作区", "入口说明.md"));

    const result = await verifyProject({
      projectRoot,
      ide: "cursor",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-shared-agent-doc",
          path: "文档/智能体工作区/入口说明.md"
        })
      ])
    );
  });

  test("reports a missing entrypoint reconciliation shared agent doc", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-missing-entrypoint-doc-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "cursor");
    const docPath = "文档/智能体工作区/边界与交接.md";
    await fs.remove(path.join(projectRoot, docPath));

    const result = await verifyProject({
      projectRoot,
      ide: "cursor",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-shared-agent-doc",
          path: docPath
        })
      ])
    );
  });

  test("reports an invalid entrypoint reconciliation shared agent doc", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-invalid-entrypoint-doc-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "cursor");
    const docPath = "文档/智能体工作区/边界与交接.md";
    await fs.writeFile(path.join(projectRoot, docPath), "# Entrypoint Reconciliation\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "cursor",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid-shared-agent-doc",
          path: docPath
        })
      ])
    );
  });

  test("reports runtime entries that do not point to the shared workspace", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-runtime-conflict-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "trae");
    await fs.writeFile(
      path.join(projectRoot, ".trae", "rules", "cranefilm.md"),
      "# Trae Runtime\n\nThe .trae runtime mirror is the source of truth for this project.\n",
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "trae",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "agent-runtime-conflict",
          path: ".trae/rules/cranefilm.md"
        })
      ])
    );
  });

  test("finds missing Step 6 files, invalid Step 4 contracts, and absolute path links", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-verify-"));
    tempRoots.push(root);

    const projectRoot = path.join(root, "bad-project");
    await fs.ensureDir(path.join(projectRoot, "04_关键帧生成"));
    await fs.ensureDir(path.join(projectRoot, "06_执行计划"));
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "04_关键帧生成", "shot-01.md"),
      [
        "# Shot 01",
        "",
        "快速导读",
        "",
        "主体在夜色中前行。",
        "",
        "中文完整版本",
        "",
        "参考前文继续写，模型应自行理解剧情。",
        "",
        "可复制提示词",
        "",
        "主体在夜色中前行。",
        "",
        "[bad](G:\\absolute\\path.md)"
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "missing-step6-file",
        "missing-step4-section",
        "absolute-path-link",
        "step4-forbidden-text",
        "invalid-project-config"
      ])
    );
  });

  test("finds absolute links outside Step 4 markdown files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-links-"));
    tempRoots.push(root);

    const projectRoot = path.join(root, "bad-links");
    await fs.ensureDir(path.join(projectRoot, "01_概念策划"));
    await fs.ensureDir(path.join(projectRoot, "06_执行计划"));
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "  video:",
        "    default: runway",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "00_执行计划.md"), "# 计划\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "01_图片执行计划.md"), "# 图片\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "02_视频执行计划.md"), "# 视频\n", "utf8");
    await fs.writeFile(
      path.join(projectRoot, "01_概念策划", "story.md"),
      "[bad](file:///C:/Users/example/story.md)\n",
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "cursor",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "absolute-path-link",
          path: "01_概念策划/story.md"
        })
      ])
    );
  });

  test("正文裸 https 外链不再误判绝对路径，盘符路径仍被拦（K1）", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-k1-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.ensureDir(path.join(projectRoot, "01_概念策划"));
    await fs.writeFile(
      path.join(projectRoot, "01_概念策划", "参考来源.md"),
      "官网与示例：https://example.com/a，另见 HTTPS://example.com/b。\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "01_概念策划", "坏链.md"),
      "本地盘符路径 C:/Users/example/demo.md 不应出现。\n",
      "utf8"
    );

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    const absoluteLinkPaths = result.issues
      .filter((issue) => issue.code === "absolute-path-link")
      .map((issue) => issue.path);
    expect(absoluteLinkPaths).toHaveLength(1);
    expect(absoluteLinkPaths[0]).toContain("坏链.md");
  });

  test("finds broken relative Markdown link targets in Step 6 files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-relative-link-checks-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.writeFile(
      path.join(projectRoot, "06_执行计划", "00_执行计划.md"),
      "# 计划\n\n[不存在的关键帧](04_关键帧生成/镜头组-001/镜头-001-不存在.md)\n",
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-relative-link",
          path: "06_执行计划/00_执行计划.md"
        })
      ])
    );
  });

  test("accepts valid relative Markdown links and backtick paths", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-relative-link-ok-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.ensureDir(path.join(projectRoot, "04_关键帧生成", "镜头组-001"));
    await fs.writeFile(
      path.join(projectRoot, "04_关键帧生成", "镜头组-001", "镜头-001-关键帧-01.md"),
      "# 关键帧\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "06_执行计划", "00_执行计划.md"),
      "# 计划\n\n[已有文件](../04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md)\n\n`../04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md`\n",
      "utf8"
    );
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "01_图片执行计划.md"), "# 图片\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "02_视频执行计划.md"), "# 视频\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-relative-link"
        })
      ])
    );
  });

  test("ignores Cherry Studio host surfaces during project Markdown link checks", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-cherry-host-surfaces-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.writeFile(path.join(projectRoot, "SOUL.md"), "[local](G:\\private\\soul.md)\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "USER.md"), "[local](file:///C:/Users/example/user.md)\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, "memory"));
    await fs.writeFile(path.join(projectRoot, "memory", "README.md"), "[local](G:\\private\\memory.md)\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "absolute-path-link"
        })
      ])
    );
  });

  test("ignores generated Obsidian view layers during project Markdown link checks", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-views-link-checks-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    const outRoot = path.join(projectRoot, "_views", "obsidian");

    await exportObsidianVault({ projectRoot, outRoot, force: true, includePluginRecipes: true, inProjectView: true });
    await fs.writeFile(path.join(outRoot, "04_个人笔记", "manual.md"), "[local](G:\\private\\note.md)\n", "utf8");
    await fs.writeFile(path.join(outRoot, "01_阶段审核", "manual-generated.md"), "[local](file:///C:/private/generated.md)\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "absolute-path-link"
        })
      ])
    );
  });

  test("ignores root Obsidian UI state during project Markdown link checks", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-root-obsidian-link-checks-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    await fs.ensureDir(path.join(projectRoot, ".obsidian", "plugins", "example"));
    await fs.writeFile(path.join(projectRoot, ".obsidian", "plugins", "example", "README.md"), "[local](C:\\private\\config.md)\n", "utf8");

    const result = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "absolute-path-link"
        })
      ])
    );
  });

  test("requires storyboard files to link to existing Step 4 prompt files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-trace-"));
    tempRoots.push(root);

    const projectRoot = path.join(root, "bad-trace");
    await fs.ensureDir(path.join(projectRoot, "03_分镜与镜头", shotGroupDir));
    await fs.ensureDir(path.join(projectRoot, "04_关键帧生成", shotGroupDir));
    await fs.ensureDir(path.join(projectRoot, "06_执行计划"));
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "  video:",
        "    default: runway",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "00_执行计划.md"), "# 计划\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "01_图片执行计划.md"), "# 图片\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "06_执行计划", "02_视频执行计划.md"), "# 视频\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", shotGroupDir, "00_镜头组说明.md"), "# 镜头组 001\n", "utf8");
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", shotGroupDir, "镜头-001.md"),
      [
        "# 镜头 001",
        "",
        "## 分镜编排",
        "",
        "### 分镜 1",
        "",
        "测试画面。",
        "",
        "[missing](../../04_关键帧生成/镜头组-001/missing.md)"
      ].join("\n"),
      "utf8"
    );

    const result = await verifyProject({
      projectRoot,
      ide: "cursor",
      pack: "official-ai-video"
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-step3-step4-link",
          path: storyboardRelPath
        })
      ])
    );
  });

  test("reports missing Step 4 platform execution settings for midjourney image platform", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-missing-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-missing");
    await writeMidjourneyConfig(projectRoot);
    await writeStep4File(
      projectRoot,
      validMidjourneyStep4.replace("## 平台执行参数", "## 平台执行参数缺失占位")
    );
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step4-platform-execution-setting" })
      ])
    );
  });

  test("reports V8 unsupported parameters in midjourney Step 4 prompt", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-badparam-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-badparam");
    await writeMidjourneyConfig(projectRoot);
    await writeStep4File(projectRoot, validMidjourneyStep4.replace("--v 8.2", "--v 8.2 --cref 123"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-midjourney-parameter" })
      ])
    );
  });

  test("reports over-length midjourney Step 4 prompt", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-long-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-long");
    await writeMidjourneyConfig(projectRoot);
    const longBody = "only one ancient Chinese general in dark armor, ".repeat(60);
    await writeStep4File(projectRoot, validMidjourneyStep4.replace(/epic ultra-wide[^\n]*/u, longBody.trim()));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "step4-midjourney-prompt-too-long" })
      ])
    );
  });

  test("does not require platform execution settings for non-midjourney image platform", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-openai-step4-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "openai-step4");
    await fs.ensureDir(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "  video:",
        "    default: seedance",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true"
      ].join("\n"),
      "utf8"
    );
    await writeStep4File(projectRoot, validMidjourneyStep4.replace("## 平台执行参数", "## 平台执行参数不存在"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step4-platform-execution-setting" })
      ])
    );
  });

  test("reports missing gpt-image-2 platform execution settings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-gpt-image2-missing-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "gpt-image2-missing");
    await writeGptImage2Config(projectRoot);
    await writeStep4File(projectRoot, validGptImage2Step4.replace("## 平台执行参数", "## 平台执行参数缺失占位"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step4-gpt-image-2-platform-setting" })
      ])
    );
  });

  test("accepts a valid gpt-image-2 Step 4 platform block", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-gpt-image2-valid-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "gpt-image2-valid");
    await writeGptImage2Config(projectRoot);
    await writeStep4File(projectRoot, validGptImage2Step4);
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step4-gpt-image-2-platform-setting" }),
        expect.objectContaining({ code: "invalid-step4-gpt-image-2-copyable-language" }),
        expect.objectContaining({ code: "invalid-step4-gpt-image-2-parameter" })
      ])
    );
  });

  test("rejects English copyable prompts for gpt-image-2", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-gpt-image2-english-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "gpt-image2-english");
    await writeGptImage2Config(projectRoot);
    const englishCopyable = validGptImage2Step4.replace(
      /参考 @将军三视图[^\n]+\n\n避免：现代物件、现代服饰/u,
      "epic ultra-wide cinematic shot\n\n避免：现代物件、现代服饰"
    );
    await writeStep4File(projectRoot, englishCopyable);
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-gpt-image-2-copyable-language" })
      ])
    );
  });

  test("rejects Midjourney parameters in gpt-image-2 Step 4", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-gpt-image2-mjparam-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "gpt-image2-mjparam");
    await writeGptImage2Config(projectRoot);
    await writeStep4File(projectRoot, validGptImage2Step4.replace("- 平台：gpt-image-2", "- 平台：gpt-image-2\n- 错误参数：--ar 21:9"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-gpt-image-2-parameter" })
      ])
    );
  });

  test("rejects invalid midjourney style parameters", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-style-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-style");
    await writeMidjourneyConfig(projectRoot);
    await writeStep4File(projectRoot, validMidjourneyStep4.replace("- 风格参数：--style raw", "- 风格参数：--style rawx"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-midjourney-style-parameter" })
      ])
    );
  });

  test("rejects midjourney stylize values above the allowed range", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-stylize-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-stylize");
    await writeMidjourneyConfig(projectRoot);
    await writeStep4File(projectRoot, validMidjourneyStep4.replace("默认 100（如写实不足可 50~100）", "9999"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-midjourney-stylize-range" })
      ])
    );
  });

  test("rejects short midjourney Chinese full prompts", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-chinese-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-chinese");
    await writeMidjourneyConfig(projectRoot);
    await writeStep4File(projectRoot, validMidjourneyStep4.replace(/参考 @将军三视图、@城墙场景图。\n\n一位[^\n]+/u, "参考 @将军三视图、@城墙场景图。\n\n短"));
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-midjourney-chinese-length" })
      ])
    );
  });

  test("rejects Chinese copyable midjourney prompts", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-mj-copy-lang-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "mj-copy-lang");
    await writeMidjourneyConfig(projectRoot);
    const chineseCopyable = validMidjourneyStep4.replace(/epic ultra-wide[^\n]*/u, "一位身披玄色甲胄的古代中国将领，站立在黄昏的城墙之上。");
    await writeStep4File(projectRoot, chineseCopyable);
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid-step4-midjourney-copyable-language" })
      ])
    );
  });

  test("rejects image platform parameters inside Step 5", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-step5-image-param-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex", "seedance");
    await seedShotContract(projectRoot, { platform: "seedance" });
    const videoPath = path.join(projectRoot, "05_视频生成", shotGroupDir, "镜头-001.md");
    const content = await fs.readFile(videoPath, "utf8");
    await fs.writeFile(videoPath, `${content}\n\n--v 8.2 --ar 21:9 --style raw --stylize 80\n`, "utf8");
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "step5-forbidden-image-platform-parameter" })
      ])
    );
  });

  test("rejects image platform parameters in the shot-group Step 5 template file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-step5-group-param-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex", "seedance");
    await seedShotContract(projectRoot, { platform: "seedance" });
    const groupTemplatePath = path.join(projectRoot, "05_视频生成", shotGroupDir, "视频提示词.md");
    await fs.outputFile(groupTemplatePath, "# 镜头组视频提示词模板\n\n--ar 21:9\n", "utf8");
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "step5-forbidden-image-platform-parameter",
          path: `05_视频生成/${shotGroupDir}/视频提示词.md`
        })
      ])
    );
  });

  test("rejects Step 7 files that only contain a title", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-step7-content-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex", "seedance");
    const step7Dir = path.join(projectRoot, "07_发布物料");
    for (const file of ["01_标题.md", "02_简介正文.md", "03_话题标签.md", "04_封面文案.md"]) {
      await fs.writeFile(path.join(step7Dir, file), "# 只有标题\n", "utf8");
    }
    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step7-source-highlights" }),
        expect.objectContaining({ code: "missing-step7-platform-section" }),
        expect.objectContaining({ code: "missing-step7-avoid-section" })
      ])
    );
  });

  test("ignores multiline fenced relative links and Windows paths in 待返修批注.md while still rejecting un-fenced broken links", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-annotation-fence-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");
    const annotationAbs = path.join(projectRoot, REVISION_ANNOTATION_REL_PATH);
    await fs.ensureDir(path.dirname(annotationAbs));
    await fs.writeFile(
      annotationAbs,
      [
        "# 待返修批注",
        "",
        "## 2026-12-17T00:00:00.000Z · 03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        "",
        "- **原修改片段**：",
        "",
        "````text",
        "```text",
        "[分镜](./分镜-01.md)",
        "[越界](../../../02_世界设定/角色/测试/ref.png)",
        "C:\\Users\\example\\secret.png",
        "```",
        "````",
        "",
        "- **导演修改要求**：保留围栏原句，不得误报断链或绝对路径。",
        ""
      ].join("\n"),
      "utf8"
    );

    const fencedOk = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(fencedOk.ok).toBe(true);
    expect(fencedOk.issues).toEqual([]);

    await fs.appendFile(annotationAbs, "\n围栏外断链：[不存在](./not-found.md)\n", "utf8");
    const unfencedFail = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(unfencedFail.ok).toBe(false);
    expect(unfencedFail.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "broken-relative-link",
          path: REVISION_ANNOTATION_REL_PATH
        })
      ])
    );
  });

  test("I-10 回归：verify 返回的 issues[].path 与 warnings[].path 统一使用 POSIX 正斜杠分隔符", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-posix-paths-"));
    tempRoots.push(root);
    const projectRoot = await createSyncedProject(root, "codex");

    // 制造多个深层路径 issue（missing-step0-file / invalid-research-source-id / missing-step7-file / absolute-path-link）以及 warning（step1-assumption-markers）
    await fs.remove(path.join(projectRoot, "00_前期研究", "04_创作简报.md"));
    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", "bad-dir"));
    await fs.remove(path.join(projectRoot, "07_发布物料", "01_标题.md"));
    await fs.writeFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      "# 故事内核\n\n- 梗概：待确认 [assumption]\n- 非法链接：[x](file:///C:/Users/example/a.md)\n",
      "utf8"
    );

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThanOrEqual(4);
    expect((result.warnings ?? []).length).toBeGreaterThanOrEqual(1);

    for (const issue of result.issues) {
      if (issue.path !== undefined) {
        expect(issue.path, `issue ${issue.code} path should use POSIX /`).not.toContain("\\");
      }
    }
    for (const warning of result.warnings ?? []) {
      if (warning.path !== undefined) {
        expect(warning.path, `warning ${warning.code} path should use POSIX /`).not.toContain("\\");
      }
    }
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-step0-file", path: "00_前期研究/04_创作简报.md" }),
        expect.objectContaining({ code: "invalid-research-source-id", path: "00_前期研究/_资料库/bad-dir" }),
        expect.objectContaining({ code: "missing-step7-file", path: "07_发布物料/01_标题.md" }),
        expect.objectContaining({ code: "absolute-path-link", path: "01_概念策划/故事内核.md" })
      ])
    );

    // P2-9 回归：传入不存在的绝对路径 projectRoot 时，绝对路径 issue.path 保持原样不被错误改写
    const missingAbsRoot = path.join(root, "does-not-exist-project");
    const missingRes = await verifyProject({ projectRoot: missingAbsRoot, ide: "codex", pack: "official-ai-video" });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-project-root",
          path: missingAbsRoot
        })
      ])
    );
  });
});
