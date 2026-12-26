import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

import { parsePlatform } from "../src/lib/cli-options.js";
import { PLATFORM_DISPLAY_NAMES, SUPPORTED_PLATFORMS } from "../src/lib/constants.js";
import { assembleContentTree, checkContentConsistency } from "../src/lib/content-assemble.js";
import { diagnoseProject } from "../src/lib/doctor.js";
import { createProject } from "../src/lib/init.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import { syncProject } from "../src/lib/sync.js";
import { SENSITIVE_AUTH_PATTERN, verifyProject } from "../src/lib/verify.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..", "..");
const packRoot = path.join(repoRoot, "packs", "official-ai-video");
const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedDreaminaContentProject(options?: {
  imagePlatform?: string;
  imageModel?: string;
  videoPlatform?: string;
  videoModel?: string;
  keyframeMode?: "all" | "on_demand" | "skip";
  aspectRatio?: string;
  maxShotSeconds?: number;
  step4Prompt?: string;
  step4Copyable?: string;
}): Promise<string> {
  const root = await makeTempDir("avw-dreamina-content-");
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "dreamina-demo",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "dreamina",
    videoPlatform: "dreamina",
    startFrom: "script",
    profile: "agile",
    keyframeMode: options?.keyframeMode ?? "all",
    aspectRatio: options?.aspectRatio ?? "21:9"
  });

  const imagePlatform = options?.imagePlatform ?? "dreamina";
  const videoPlatform = options?.videoPlatform ?? "dreamina";
  const imageModelLine = options?.imageModel ? `    model: ${options.imageModel}\n` : "";
  const videoModelLine = options?.videoModel ? `    model: ${options.videoModel}\n` : "";
  const maxShotSecondsLine = `    max_shot_seconds: ${String(options?.maxShotSeconds ?? 30)}\n`;

  await fs.writeFile(
    path.join(projectRoot, "project.config.yaml"),
    [
      "pack: official-ai-video",
      "ide: codex",
      `aspect_ratio: "${options?.aspectRatio ?? "21:9"}"`,
      "platforms:",
      "  image:",
      `    default: ${imagePlatform}`,
      ...(imageModelLine ? [imageModelLine.trimEnd()] : []),
      "  video:",
      `    default: ${videoPlatform}`,
      ...(videoModelLine ? [videoModelLine.trimEnd()] : []),
      maxShotSecondsLine.trimEnd(),
      "workflow:",
      "  research_step:",
      "    enabled: false",
      "  enhanced_flow:",
      "    enabled: true",
      `  keyframe_mode: ${options?.keyframeMode ?? "all"}`,
      "  profile: agile",
      "content:",
      "  format_version: 1",
      ""
    ].join("\n"),
    "utf8"
  );

  // Step 1 决策记录与剧本，避免触发 Step 1 软警告与台词检查误报
  await fs.writeFile(
    path.join(projectRoot, "01_概念策划", "00_决策记录.md"),
    [
      "# 决策记录",
      "",
      "| 编号 | 级别 | 决策 | 状态 |",
      "| --- | --- | --- | --- |",
      "| P0-01 | P0 | 即梦画布非桌面制作流程 | confirmed |",
      "",
      "## 访谈记录",
      "",
      "- 第 1 组（2026-12-17，P0-01）：确认采用即梦画布执行图片与视频任务。",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "01_概念策划", "剧本.md"),
    ["# 剧本", "", "## 第 1 场：清晨茶馆", "", "林青推门走进茶馆，把木匣放在桌面上。", ""].join("\n"),
    "utf8"
  );

  // Step 2 参考资产（人物、场景、道具 — D64 单实体一目录，无 _媒体/）
  const roleDir = path.join(projectRoot, "02_世界设定", "角色", "林青");
  const sceneAssetDir = path.join(projectRoot, "02_世界设定", "场景", "老茶馆");
  const propDir = path.join(projectRoot, "02_世界设定", "道具", "漆木匣");
  const roleImg = path.join(roleDir, "角色-001_林青_三视图_v001_c01.png");
  const sceneImg = path.join(sceneAssetDir, "场景-001_老茶馆_场景图_v001_c01.png");
  const propImg = path.join(propDir, "道具-001_漆木匣_道具图_v001_c01.png");
  for (const imgPath of [roleImg, sceneImg, propImg]) {
    await fs.ensureDir(path.dirname(imgPath));
    await fs.writeFile(imgPath, "fake-png-bytes", "utf8");
  }
  await fs.writeFile(
    path.join(roleDir, "00_林青.md"),
    [
      "# 林青",
      "",
      "- 主角色：是",
      "- 三视图引用：[@林青三视图](角色-001_林青_三视图_v001_c01.png)",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(sceneAssetDir, "00_老茶馆.md"),
    [
      "# 老茶馆",
      "",
      "- 需要场景图：是",
      "- 场景图引用：[@老茶馆场景图](场景-001_老茶馆_场景图_v001_c01.png)",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(propDir, "00_漆木匣.md"),
    [
      "# 漆木匣",
      "",
      "- 所属：林青",
      "- 需要道具图：是",
      "- 道具图引用：[@漆木匣道具图](道具-001_漆木匣_道具图_v001_c01.png)",
      "- 描述：深褐色旧漆木匣",
      "- 画面中必须避免的内容（已知瑕疵）：禁止出现现代金属密码扣",
      ""
    ].join("\n"),
    "utf8"
  );

  // 内容树（03_分镜与镜头/场-001 / 镜头组-001 / 镜头-001 / 分镜-01）
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_清晨茶馆");
  const groupDir = path.join(sceneDir, "镜头组-001_推门入室");
  const shotDir = path.join(groupDir, "镜头-001_林青落座");
  await fs.ensureDir(shotDir);

  await fs.writeFile(
    path.join(sceneDir, "00_场总览.md"),
    ["# 场-001：清晨茶馆", "", "<!-- avw:auto:start name=场镜头组表 -->", "<!-- avw:auto:end name=场镜头组表 -->", ""].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(groupDir, "00_镜头组总览.md"),
    ["# 镜头组-001：推门入室", "", "<!-- avw:auto:start name=组镜头表 -->", "<!-- avw:auto:end name=组镜头表 -->", ""].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头-001：林青落座",
      "",
      "- 所属场与组：场-001 / 镜头组-001",
      "- 观看顺序：1",
      "- 目标时长：12 秒",
      "- 参考资产要求：@林青三视图、@老茶馆场景图、@漆木匣道具图",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "把 @林青三视图 中的林青作为主体1，把 @老茶馆场景图 中的茶馆大堂作为主体2，把 @漆木匣道具图 中的旧木匣作为主体3。",
      "",
      "参考主体1、主体2和主体3，生成林青走进茶馆并放下木匣的连续镜头。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "整体写实自然光影，木质肌理清晰，无配乐、无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "<!-- avw:manual:start name=自定义负面约束 -->",
      "- 不得让林青身穿现代风衣或携带电子设备。",
      "<!-- avw:manual:end name=自定义负面约束 -->",
      ""
    ].join("\n"),
    "utf8"
  );

  const defaultPrompt =
    options?.step4Prompt ??
    "参考 @林青三视图、@老茶馆场景图、@漆木匣道具图。清晨微光照进老茶馆木窗，林青站在木桌旁，双手将旧漆木匣轻轻放到桌面中央，前景为茶杯与木桌边缘，背景为错落木柱与虚化窗格，写实电影质感。\n\n避免：现代电子表、塑料反光、过度磨皮";
  const defaultCopyable = options?.step4Copyable ?? defaultPrompt;

  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：入座放匣",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景平视",
      "- **人物与位置**：林青位于画面中景木桌旁，正面微侧向木窗",
      "- **背景与光线**：清晨斜射柔光穿过木窗照亮茶馆桌面",
      "- **动作起止**：林青走近木桌并双手把漆木匣轻放在桌面",
      "- **拍法**：轻微缓推",
      "- **声音**：木地板脚步声与木匣落桌轻响",
      "- **与前后衔接**：林青刚推门进入大堂，准备开口交谈",
      "",
      "## 二、关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：林青双手将漆木匣平稳落在木桌中央的稳定瞬间",
      "- 稳定画面状态：林青站立于木桌旁，木匣处于桌面中央",
      "- 选择理由：同时锁定人物、场景与核心道具关系",
      "",
      "```text",
      defaultPrompt,
      "```",
      "",
      "```text",
      defaultCopyable,
      "```",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景平视，镜头缓慢前推；林青迈步走到木桌旁，神情沉稳，双手将漆木匣放在桌面中央；窗外晨光微亮，空气中微尘轻浮；同步木地板轻微脚步声与木匣落桌轻响。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );

  return projectRoot;
}

describe("dreamina non-desktop compatibility", () => {
  test("registers dreamina in SUPPORTED_PLATFORMS, PLATFORM_DISPLAY_NAMES, CLI parser, and project-config", async () => {
    expect(SUPPORTED_PLATFORMS).toContain("dreamina");
    expect(PLATFORM_DISPLAY_NAMES.dreamina).toBe("即梦（Dreamina）");
    expect(parsePlatform("dreamina", "image platform")).toBe("dreamina");
    expect(parsePlatform("dreamina", "video platform")).toBe("dreamina");

    const root = await makeTempDir("avw-dreamina-cfg-");
    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "cfg-dreamina",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "dreamina",
      videoPlatform: "dreamina",
      startFrom: "script",
      aspectRatio: "21:9"
    });

    const configPath = path.join(projectRoot, "project.config.yaml");
    const raw = await fs.readFile(configPath, "utf8");
    await fs.writeFile(
      configPath,
      raw.replace("image:\n    default: dreamina", "image:\n    default: dreamina\n    model: Seedream 5.5").replace(
        "video:\n    default: dreamina",
        "video:\n    default: dreamina\n    model: Seedance 2.5\n    max_shot_seconds: 30"
      ),
      "utf8"
    );

    const parsed = await readProjectConfig(projectRoot);
    expect(parsed.issues).toEqual([]);
    expect(parsed.config?.platforms.image).toEqual({ default: "dreamina", model: "Seedream 5.5" });
    expect(parsed.config?.platforms.video).toEqual({
      default: "dreamina",
      model: "Seedance 2.5",
      max_shot_seconds: 30
    });
  });

  test("syncProject distributes platform-dreamina-canvas.md to all supported IDE mirrors cleanly", async () => {
    const ides = ["codex", "cursor", "claude-code", "trae"] as const;
    const targetByIde: Record<(typeof ides)[number], string[]> = {
      codex: [".codex", "cranefilm", "indexes", "platform-dreamina-canvas.md"],
      cursor: [".cursor", "cranefilm", "indexes", "platform-dreamina-canvas.md"],
      "claude-code": [".claude", "cranefilm", "indexes", "platform-dreamina-canvas.md"],
      trae: [".trae", "documents", "cranefilm", "indexes", "platform-dreamina-canvas.md"]
    };

    for (const ide of ides) {
      const root = await makeTempDir(`avw-dreamina-sync-${ide}-`);
      const projectRoot = await createProject({
        targetRoot: root,
        projectName: `sync-${ide}`,
        pack: "official-ai-video",
        ide,
        imagePlatform: "dreamina",
        videoPlatform: "dreamina",
        startFrom: "script"
      });
      await syncProject({ repoRoot, projectRoot, pack: "official-ai-video", ide });
      const mirroredDoc = path.join(projectRoot, ...targetByIde[ide]);
      expect(await fs.pathExists(mirroredDoc)).toBe(true);
      const text = await fs.readFile(mirroredDoc, "utf8");
      expect(text).toContain("dreamina-canvas");
      expect(text).toContain("media ingest");
      expect(text).not.toMatch(/[A-Za-z]:[\\/]|file:\/\/|vscode:\/\//u);
    }
  });

  test("assembles Step 4/5 files for dreamina, passes consistency, verifyProject, and prompt-linter", async () => {
    const projectRoot = await seedDreaminaContentProject({
      imagePlatform: "dreamina",
      imageModel: "Seedream 5.5",
      videoPlatform: "dreamina",
      videoModel: "Seedance 2.5",
      aspectRatio: "21:9",
      maxShotSeconds: 30
    });

    const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(assembled.ok).toBe(true);
    expect(assembled.issues).toEqual([]);

    const step4Path = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    const step4Content = await fs.readFile(step4Path, "utf8");
    expect(step4Content).toContain("| 图片平台 | dreamina |");
    expect(step4Content).toContain("| 平台显示名 | 即梦（Dreamina） |");
    expect(step4Content).toContain("| 执行模型 | Seedream 5.5 |");
    expect(step4Content).toContain("platform=dreamina; model=Seedream 5.5; aspect=21:9");
    expect(step4Content).not.toContain("lib-image-2");
    expect(step4Content).not.toContain("GPT Image 2");
    expect(step4Content).not.toContain("--v 8.2");
    expect(step4Content).not.toContain("--style raw");

    const step5Path = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");
    const step5Content = await fs.readFile(step5Path, "utf8");
    expect(step5Content).toContain("| 默认视频平台 | 即梦（Dreamina）（dreamina） |");
    expect(step5Content).toContain("| 执行模型 | Seedance 2.5 |");
    expect(step5Content).toContain("m2v");
    expect(step5Content).toContain("first_last_frame");
    expect(step5Content).toContain("#### 画布执行卡");
    expect(step5Content).toContain("即梦画布节点映射");
    expect(step5Content).toContain("--ref node:<id>");

    const consistency = await checkContentConsistency(projectRoot);
    expect(consistency.issues).toEqual([]);

    const verification = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verification.issues).toEqual([]);
    expect(verification.ok).toBe(true);

    const { config } = await readProjectConfig(projectRoot);
    const cleanLint = await lintProjectPrompts({ projectRoot, config });
    expect(cleanLint.issues).toEqual([]);
    expect(cleanLint.warnings).toEqual([]);

    // 确认 dreamina 在内容树模式下的关键帧提示词不会被误判为占位而跳过 Prompt Linter 检查
    const storyboardPath = path.join(
      projectRoot,
      "03_分镜与镜头",
      "场-001_清晨茶馆",
      "镜头组-001_推门入室",
      "镜头-001_林青落座",
      "分镜-01.md"
    );
    const storyboardContent = await fs.readFile(storyboardPath, "utf8");
    await fs.writeFile(
      storyboardPath,
      storyboardContent.replace("林青站在木桌旁", "林青站在朝东墙角木桌旁"),
      "utf8"
    );
    const dirtyLint = await lintProjectPrompts({ projectRoot, config });
    expect(dirtyLint.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "prompt-compass-word" })])
    );
  });

  test("rejects missing dreamina platform section, English-only copyable prompt, and Midjourney parameters with doctor guidance", async () => {
    const projectRoot = await seedDreaminaContentProject({ imagePlatform: "dreamina", videoPlatform: "dreamina" });
    await assembleContentTree(projectRoot, { skipBackup: true });

    const step4Path = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    const validStep4 = await fs.readFile(step4Path, "utf8");

    // 1. 缺少 dreamina 平台参数
    await fs.writeFile(step4Path, validStep4.replace("#### 平台执行参数", "#### 平台参数缺失"), "utf8");
    const missingResult = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(missingResult.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-step4-dreamina-platform-setting" })])
    );
    const missingDoctor = await diagnoseProject({
      issues: missingResult.issues.filter((i) => i.code === "missing-step4-dreamina-platform-setting"),
      defaultVideoPlatform: "dreamina"
    });
    expect(missingDoctor).toContain("Step 4 Dreamina");
    expect(missingDoctor).toContain("platform-dreamina-canvas.md");

    // 2. 可复制提示词写成纯英文
    const englishCopyable = validStep4.replace(
      /#### 可复制提示词\s*```text\s*[\s\S]*?```/u,
      "#### 可复制提示词\n\n```text\nA cinematic still inside an old tea house.\n\nAvoid: plastic skin\n```"
    );
    await fs.writeFile(step4Path, englishCopyable, "utf8");
    const langResult = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(langResult.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-step4-dreamina-copyable-language" })])
    );

    // 3. 混入 Midjourney 参数
    const mjParam = validStep4.replace("| 画幅 | 21:9 |", "| 画幅 | 21:9 |\n| 错误参数 | --ar 21:9 --style raw |");
    await fs.writeFile(step4Path, mjParam, "utf8");
    const paramResult = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(paramResult.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-step4-dreamina-parameter" })])
    );
  });

  test("exempts on_demand / skip keyframes and allows midjourney image + dreamina video hybrid projects", async () => {
    const onDemandRoot = await seedDreaminaContentProject({
      imagePlatform: "dreamina",
      videoPlatform: "dreamina",
      keyframeMode: "on_demand",
      step4Prompt: "画布对话直接生成：按分镜一稳定状态出图",
      step4Copyable: "画布对话直接生成"
    });
    await assembleContentTree(onDemandRoot, { skipBackup: true });
    const onDemandVerify = await verifyProject({ projectRoot: onDemandRoot, ide: "codex", pack: "official-ai-video" });
    expect(onDemandVerify.issues).toEqual([]);

    const hybridRoot = await makeTempDir("avw-mj-dreamina-hybrid-");
    const hybridProject = path.join(hybridRoot, "mj-dreamina-hybrid");
    for (const dir of [
      "01_概念策划",
      "02_世界设定",
      "03_分镜与镜头/镜头组-001",
      "04_关键帧生成/镜头组-001",
      "05_视频生成/镜头组-001",
      "06_执行计划"
    ]) {
      await fs.ensureDir(path.join(hybridProject, ...dir.split("/")));
    }
    await fs.writeFile(
      path.join(hybridProject, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: midjourney",
        "  video:",
        "    default: dreamina",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "  keyframe_mode: skip",
        ""
      ].join("\n"),
      "utf8"
    );
    for (const f of ["00_执行计划.md", "01_图片执行计划.md", "02_视频执行计划.md"]) {
      await fs.writeFile(path.join(hybridProject, "06_执行计划", f), `# ${f}\n`, "utf8");
    }
    await fs.writeFile(
      path.join(hybridProject, "03_分镜与镜头", "镜头组-001", "00_镜头组说明.md"),
      "# 镜头组-001\n\n- 镜头顺序：镜头-001\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(hybridProject, "03_分镜与镜头", "镜头组-001", "镜头-001.md"),
      "# 镜头-001：晨光入室\n\n### 分镜 1\n\n- 画面：林青走入木屋茶馆。\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(hybridProject, "05_视频生成", "镜头组-001", "镜头-001.md"),
      [
        "# 镜头-001：晨光入室",
        "",
        "## 元信息",
        "",
        "- 镜头组：group-001",
        "- 镜头编号：shot-001",
        "",
        "## 可复制提示词",
        "",
        "```text",
        "镜头1：中景，林青走入木屋茶馆，桌上放着木匣，无配乐、无字幕。",
        "```",
        "",
        "## 负面约束",
        "",
        "- 不得超过 15 秒。",
        "- 不得让人物服装变成现代西装。",
        "",
        "## 平台执行设置",
        "",
        "- 默认视频平台：dreamina",
        "- 执行方式：first_last_frame",
        "- 目标时长：10 秒",
        "- 画幅：16:9",
        "- 参考素材：无额外参考素材",
        "- 素材上传顺序：首帧图",
        "- 负面约束：见上方负面约束区块",
        "",
        "## 参考素材映射",
        "",
        "- 首帧图：待补充",
        ""
      ].join("\n"),
      "utf8"
    );
    await syncProject({ repoRoot, projectRoot: hybridProject, pack: "official-ai-video", ide: "codex" });
    const hybridVerify = await verifyProject({ projectRoot: hybridProject, ide: "codex", pack: "official-ai-video" });
    expect(hybridVerify.issues).toEqual([]);
  });

  test("pack index and 5 skill pairs encode dreamina-canvas + media ingest without secrets or absolute links", async () => {
    const indexDoc = await fs.readFile(path.join(packRoot, "workflow", "indexes", "platform-dreamina-canvas.md"), "utf8");
    expect(indexDoc).toContain("dreamina-canvas");
    expect(indexDoc).toContain("auth login");
    expect(indexDoc).toContain("auth wait");
    expect(indexDoc).toContain("node quote");
    expect(indexDoc).toContain("operation wait");
    expect(indexDoc).toContain("resource download");
    expect(indexDoc).toContain("media ingest");
    expect(indexDoc).toContain("项目级画布绑定");
    expect(indexDoc).toContain(".cranefilm/dreamina-bindings.json");
    expect(indexDoc).toContain("cranefilm dreamina status|bind|unbind|lookup-upload|record-upload");
    expect(indexDoc).not.toMatch(SENSITIVE_AUTH_PATTERN);
    expect(indexDoc).not.toMatch(/[A-Za-z]:[\\/]|file:\/\/|vscode:\/\//u);

    const skillNames = ["film-setter", "film-image-prompter", "film-video-prompter", "film-producer", "film-workflow"];
    for (const skill of skillNames) {
      const longform = await fs.readFile(path.join(packRoot, "skills-longform", `${skill}.md`), "utf8");
      const bundle = await fs.readFile(path.join(packRoot, "skills", skill, "SKILL.md"), "utf8");
      for (const content of [longform, bundle]) {
        expect(content, `${skill} should mention dreamina-canvas`).toContain("dreamina-canvas");
        expect(content, `${skill} should mention media ingest`).toContain("media ingest");
        expect(content, `${skill} should mention platform-dreamina-canvas.md`).toContain("platform-dreamina-canvas.md");
        expect(content, `${skill} must not trigger sensitive auth pattern`).not.toMatch(SENSITIVE_AUTH_PATTERN);
        expect(content, `${skill} must not contain absolute paths`).not.toMatch(/[A-Za-z]:[\\/]|file:\/\/|vscode:\/\//u);
      }
    }
  });
});
