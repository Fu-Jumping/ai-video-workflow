import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assembleContentTree,
  buildCanvasExecutionCard,
  checkContentConsistency,
  collectShotNegativeConstraints,
  loadMaterialIndex,
  readGeneratedFileHash,
  renderStep4File,
  renderStep5File,
  shotReferenceAssets,
  stampGeneratedFile,
  stripGeneratedFileHash
} from "../src/lib/content-assemble.js";
import {
  declaredReferenceAssetTokens,
  extractDeclaredTokenFileLinks
} from "../src/lib/reference-assets.js";
import {
  buildContentTree,
  idNumber,
  shotIdFromDirectory,
  shotSortKey
} from "../src/lib/content-tree.js";
import { extractEdlEntries, renderJianyingEdlMarkdown, step6EdlRelPath } from "../src/lib/jianying-edl.js";
import {
  buildShotGraph,
  listStepMarkdownFiles,
  shotFileNumber,
  shotIdFromFileName
} from "../src/lib/shot-graph.js";

const tempDirs: string[] = [];

async function makeTempProject(configYaml: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "avw-upgrade-"));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, "project.config.yaml"), configYaml, "utf8");
  return dir;
}

const DEFAULT_CONFIG = `pack: official-ai-video
ide: codex
aspect_ratio: "21:9"
platforms:
  image:
    default: midjourney
  video:
    default: seedance
    model: Seedance 2.5
workflow:
  enhanced_flow:
    enabled: true
content:
  format_version: 1
`;

async function seedMinimalTree(projectRoot: string): Promise<void> {
  const contentDir = path.join(projectRoot, "03_分镜与镜头");
  await fs.ensureDir(contentDir);
  await fs.writeFile(path.join(contentDir, "00_镜头总表.md"), "# 镜头总表\n", "utf8");
  await fs.writeFile(path.join(contentDir, "01_分镜总表.md"), "# 分镜总表\n", "utf8");
}

function dispatchSection(sheetContent: string, shotId: string): string {
  const marker = new RegExp(`<!--\\s*avw:dispatch:start\\b[^>]*\\bshot=${shotId}(?:\\s|-->)[\\s\\S]*?<!--\\s*avw:dispatch:end\\s*-->`, "u");
  return sheetContent.match(marker)?.[0] ?? "";
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe("content assemble upgrade (Module 2)", () => {
  it("extracts custom negatives, common section exclusions without trailing prose, and known_defects from media records and Step 2", async () => {
    const projectRoot = await makeTempProject(DEFAULT_CONFIG);
    await seedMinimalTree(projectRoot);

    const step2Dir = path.join(projectRoot, "02_世界设定");
    const propDir = path.join(step2Dir, "道具", "旧盘与红白塑料袋");
    const sceneSettingDir = path.join(step2Dir, "场景", "老陈家卧室");
    await fs.ensureDir(propDir);
    await fs.ensureDir(sceneSettingDir);
    await fs.writeFile(path.join(propDir, "道具-017_塑料袋_v001_c01.jpg"), "fake-jpg", "utf8");
    await fs.writeFile(path.join(sceneSettingDir, "老陈家卧室_西面_v002_c02.jpg"), "fake-jpg", "utf8");

    await fs.writeFile(
      path.join(propDir, "00_旧盘与红白塑料袋.md"),
      [
        "# 旧盘与红白塑料袋",
        "",
        "| 道具 | 引用 | 文件 | 重要纠偏 |",
        "| --- | --- | --- | --- |",
        "| 塑料袋 | @旧盘与红白塑料袋道具图 | [图](道具-017_塑料袋_v001_c01.jpg) | **重要纠偏**：绝不将旧搪瓷盘带入上坟画面 |"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(sceneSettingDir, "00_老陈家卧室.md"),
      [
        "# 老陈家卧室",
        "- 需要场景图：是",
        "- 场景图引用：@老陈家卧室场景图",
        "- 已入库候选对应：",
        "  - @老陈家卧室_白天西面场景图 → [c02 西面](老陈家卧室_西面_v002_c02.jpg)：朝西拍衣柜。",
        "  - @老陈家卧室_白天南面场景图 → [c01 南面](老陈家卧室_南面_v002_c01.jpg)：朝南拍火炕。",
        "- 画面中必须避免的内容：",
        "  - **西柜右镜门人影穿帮**：严禁复现 v002_c02 右镜门内黑影人像。",
        "  - **南窗漏橘**：仅 c01 需注意窗台橘子。"
      ].join("\n"),
      "utf8"
    );

    const mediaRecordsDir = path.join(projectRoot, "素材记录");
    await fs.ensureDir(mediaRecordsDir);
    await fs.writeFile(
      path.join(mediaRecordsDir, "老陈家卧室_场景图.md"),
      [
        "---",
        "记录类型: 素材",
        "记录版本: 1",
        "身份键: scene:老陈家卧室/场景图",
        "类别: 场景",
        "对象编号: 老陈家卧室",
        "用途: 场景图",
        "展示名: 老陈家卧室_场景图",
        "来源: 导入",
        "当前选用: 老陈家卧室_西面_v002_c02.jpg",
        "创建时间: 2026-12-11T00:00:00Z",
        "更新时间: 2026-12-11T00:00:00Z",
        "启用清单:",
        "  - fileName: 老陈家卧室_西面_v002_c02.jpg",
        "    subtag: \"@老陈家卧室_白天西面场景图\"",
        "    enabled: true",
        "    status: accepted",
        "    known_defects:",
        "      - 衣柜镜门内残影",
        "候选:",
        "  - 版本: v002",
        "    候选: c02",
        "    文件: 老陈家卧室_西面_v002_c02.jpg",
        "    平台: 平台已完成",
        "    下载: 已下载",
        "    审核: 已审可用",
        "    选用: 是",
        "    子标签: \"@老陈家卧室_白天西面场景图\"",
        "    已知瑕疵:",
        "      - 镜面边缘反光过亮",
        "---",
        "# 老陈家卧室_场景图",
        ""
      ].join("\n"),
      "utf8"
    );

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001_开篇", "镜头组-001_对白", "镜头-029_明年还整不");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001_开篇", "00_场总览.md"),
      "# 场-001 场总览\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001_开篇", "镜头组-001_对白", "00_镜头组总览.md"),
      "# 镜头组-001 镜头组总览\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "00_镜头-029_明年还整不.md"),
      [
        "# 镜头 029：明年还整不",
        "",
        "- 观看顺序：29",
        "- 目标时长：15 秒",
        "",
        "<!-- avw:auto:start name=分镜速览 -->",
        "<!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 -->",
        "<!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "以 @老陈家卧室_白天西面场景图 固定背景，手持 @旧盘与红白塑料袋道具图 装物。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 -->",
        "<!-- avw:auto:end name=镜头段拼装 -->",
        "<!-- avw:manual:start name=自定义负面约束 -->",
        "- 手指畸变",
        "- 镜面边缘反光过亮",
        "<!-- avw:manual:end name=自定义负面约束 -->",
        "",
        "## 六、共同要求与生成设置",
        "",
        "**全镜共同要求**",
        "",
        "- 座位严格区分：老陈在西侧（`@老陈家卧室_白天西面场景图`，提交平台时负面约束栏须追加排除：**衣柜右镜门内模糊黑影人像、把大窗户错误画到老陈身后**）；小周坐在火炕一侧（不出现在西侧背景里）。",
        "- 不拍多余路人；`@烧纸灰堆道具图` 不绑定。",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：老陈问话",
        "",
        "## 一、本段正文",
        "- **本段摘要**：老陈看着茶杯轻声问：“那啥……明年我还帮你们整不？”",
        "",
        "## 二、关键帧",
        "> 本段没有单独关键帧。",
        "",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：老陈问：“明年还整不？”无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);

    const step5Path = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");
    const step5Sheet = await fs.readFile(step5Path, "utf8");
    const step5Content = dispatchSection(step5Sheet, "shot-029");
    expect(step5Content).toContain("- 排除：手指畸变");
    expect(step5Content).toContain("- 排除：衣柜右镜门内模糊黑影人像");
    expect(step5Content).toContain("- 排除：把大窗户错误画到老陈身后");
    // 绝不吞入同一行后续非负面 prose
    expect(step5Content).not.toContain("小周坐在火炕一侧");
    // 来自素材记录 known_defects 与 Step 2 重要纠偏 / 必须避免
    expect(step5Content).toContain("衣柜镜门内残影");
    expect(step5Content).toContain("镜面边缘反光过亮");
    expect(step5Content).toContain("绝不将旧搪瓷盘带入上坟画面");
    expect(step5Content).toContain("西柜右镜门人影穿帮");
    // 不引入未绑定资产的 c01 提示，也不泄漏 @烧纸灰堆道具图
    expect(step5Content).not.toContain("南窗漏橘");
    expect(step5Content).not.toContain("@烧纸灰堆道具图");
    // 自定义与重复条目应去重
    expect(step5Content.match(/镜面边缘反光过亮/gu)?.length).toBe(2); // 1 in 负面约束, 1 in 画布执行卡

    // 引号内断句修复验证 & 完整视频提示词预览自动区块
    const shotSummary = await fs.readFile(path.join(shotDir, "00_镜头-029_明年还整不.md"), "utf8");
    expect(shotSummary).toContain("“那啥……明年我还帮你们整不？”");
    expect(shotSummary).toContain("<!-- avw:auto:start name=完整视频提示词预览 -->");
    // 无关键帧输入方式与画布执行卡验证
    expect(step5Content).toContain("| 输入方式 | 多图参考直驱 + 文字提示词（无独立关键帧） |");
    expect(step5Content).toContain("## 画布执行卡");
    expect(step5Content).toContain("`{{Mixed 1}}`");
    expect(step5Content).toContain("`{{Mixed 2}}`");
    // 哈希注释在文件末尾
    expect(step5Sheet.trimEnd().endsWith("-->")).toBe(true);
    expect(step5Sheet.startsWith("# 视频发片提示词总单")).toBe(true);
    expect(step5Content).toContain("### 镜头-029：");
  });

  it("strictly scopes @ asset extraction to prompt segments with clause-level negation filtering", async () => {
    const projectRoot = await makeTempProject(DEFAULT_CONFIG);
    await seedMinimalTree(projectRoot);
    await fs.ensureDir(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-012"));
    await fs.ensureDir(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-026"));

    // 镜头-012：前段第一句含「排除白天窗光...」，同一段后续子句包含 5 个合法 @ 资产
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-012", "00_镜头-012.md"),
      [
        "# 镜头 012：取冻菜",
        "- 观看顺序：12",
        "- 目标时长：15 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "参考图只取布局、人物与器物，排除白天窗光、阳光和明亮天空。以 @老陈_年长室外夹克三视图 固定人物；冰箱参考 @老陈家厨房_旧冰箱开门近景场景图 与 @老式旧冰箱道具图，冻菜参考 @塑料筐四袋冻熟年菜道具图；关门后厨房参考 @老陈家厨房_外屋全景场景图。衔接帧用 @镜头011尾帧_衔接帧。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "<!-- avw:manual:start name=视频提示词后段 --><!-- avw:manual:end name=视频提示词后段 -->",
        "## 六、共同要求",
        "- `@被禁用道具图` 不绑定。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-012", "分镜-01.md"),
      [
        "# 分镜-01：开冰箱",
        "## 一、本段正文",
        "- **本段摘要**：老陈打开冰箱。",
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：老陈拉开冰箱。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    // 镜头-026：分镜-03 的文字说明段落含 @南方鲜亮大橘子_完整态道具图，但视频提示词代码块和前段都没有它
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-026", "00_镜头-026.md"),
      [
        "# 镜头 026：归程",
        "- 观看顺序：26",
        "- 目标时长：11 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "以 @老陈_雷锋帽军大衣三视图 固定老陈，以 @冰封小河场景图 固定冰河。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "<!-- avw:manual:start name=视频提示词后段 --><!-- avw:manual:end name=视频提示词后段 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-026", "分镜-01.md"),
      [
        "# 分镜-01：踏冰",
        "## 一、本段正文",
        "- **本段摘要**：远景踏冰。",
        "## 二、关键帧",
        "> 说明：参考 @南方鲜亮大橘子_完整态道具图。",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：高空俯瞰走回。无配乐、无字幕。",
        "```",
        "## 四、参考图与本段结果",
        "| 用途 | 引用 |",
        "| --- | --- |",
        "| 橘子 | `@南方鲜亮大橘子_完整态道具图` |"
      ].join("\n"),
      "utf8"
    );

    const tree = await buildContentTree(projectRoot);
    const shot12 = tree.shots.find((s) => s.shotId === "shot-012")!;
    const assets12 = shotReferenceAssets(shot12).map((t) => t.token);
    expect(assets12).toEqual([
      "@老陈_年长室外夹克三视图",
      "@老陈家厨房_旧冰箱开门近景场景图",
      "@老式旧冰箱道具图",
      "@塑料筐四袋冻熟年菜道具图",
      "@老陈家厨房_外屋全景场景图",
      "@镜头011尾帧_衔接帧"
    ]);
    expect(assets12).not.toContain("@被禁用道具图");

    const shot26 = tree.shots.find((s) => s.shotId === "shot-026")!;
    const assets26 = shotReferenceAssets(shot26).map((t) => t.token);
    expect(assets26).toEqual(["@老陈_雷锋帽军大衣三视图", "@冰封小河场景图"]);
    expect(assets26).not.toContain("@南方鲜亮大橘子_完整态道具图");

    const index = await loadMaterialIndex(projectRoot);
    const step5_26 = renderStep5File(shot26, "seedance", index, { aspectRatio: "21:9", videoModel: "Seedance 2.5" });
    expect(step5_26).not.toContain("@南方鲜亮大橘子_完整态道具图");
    expect(step5_26).toContain("| 素材上传顺序 | 老陈_雷锋帽军大衣三视图、冰封小河场景图 |");
  });

  it("supports 镜头-007a insert numbering, configurable max_shot_seconds, and Step 4 platform/stylize cleanup", async () => {
    expect(shotIdFromDirectory("镜头-007a_插镜")).toBe("shot-007a");
    expect(shotIdFromDirectory("镜头-7b")).toBe("shot-007b");
    expect(idNumber("shot-007a")).toBe(7);
    expect(shotSortKey("shot-007")).toBeLessThan(shotSortKey("shot-007a"));
    expect(shotSortKey("shot-007a")).toBeLessThan(shotSortKey("shot-007b"));
    expect(shotSortKey("shot-007b")).toBeLessThan(shotSortKey("shot-008"));
    expect(shotIdFromFileName("镜头-007a.md")).toBe("shot-007a");
    expect(shotFileNumber("shot-007a")).toBe("007a");

    const projectRoot = await makeTempProject(`pack: official-ai-video
ide: codex
aspect_ratio: "21:9"
platforms:
  image:
    default: nanobanana
  video:
    default: seedance
    model: Seedance 2.5
    max_shot_seconds: 30
workflow:
  enhanced_flow:
    enabled: true
content:
  format_version: 1
`);
    await seedMinimalTree(projectRoot);
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    for (const [dirName, order, dur] of [
      ["镜头-007", "7", "25 秒"],
      ["镜头-007a_补拍", "8", "35 秒"],
      ["镜头-008", "9", "10 秒"]
    ] as const) {
      const sDir = path.join(groupDir, dirName);
      await fs.ensureDir(sDir);
      await fs.writeFile(
        path.join(sDir, `00_${dirName}.md`),
        [
          `# ${dirName}`,
          `- 观看顺序：${order}`,
          `- 目标时长：${dur}`,
          "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
          "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
          "<!-- avw:manual:start name=视频提示词前段 --><!-- avw:manual:end name=视频提示词前段 -->",
          "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
          "<!-- avw:manual:start name=视频提示词后段 --><!-- avw:manual:end name=视频提示词后段 -->"
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(
        path.join(sDir, "分镜-01.md"),
        [
          "# 分镜-01",
          "## 一、本段正文",
          "- **本段摘要**：动作。",
          "## 二、关键帧",
          dirName.includes("007a")
            ? "#### 关键帧 01\n- 对应分镜：分镜 1\n- 关键时刻：【特别注明：交由往画布上传内容的对话自行直接生成】空桌面"
            : "> 无",
          "## 三、视频提示词片段",
          "```text",
          "镜头1：画面内容。无配乐、无字幕。",
          "```"
        ].join("\n"),
        "utf8"
      );
    }

    // 确认 _衔接帧 目录不会被 listStepMarkdownFiles 当成镜头文件
    await fs.ensureDir(path.join(projectRoot, "05_视频生成", "_衔接帧"));
    await fs.writeFile(path.join(projectRoot, "05_视频生成", "_衔接帧", "镜头-007_衔接帧.md"), "# 衔接帧", "utf8");
    const step5Files = await listStepMarkdownFiles(projectRoot, 5);
    expect(step5Files).toEqual([]);

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    // 25秒 <= 30秒 不报错；35秒 > 30秒 报 shot-duration-exceeded
    const durationIssues = res.issues.filter((i) => i.code === "shot-duration-exceeded");
    expect(durationIssues).toHaveLength(1);
    expect(durationIssues[0]!.path).toContain("00_镜头-007a");

    // Step 4 验证：无现代服装、nanobanana 平台渲染、画布自生关键帧提示
    const kfPath = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    const kfContent = dispatchSection(await fs.readFile(kfPath, "utf8"), "shot-007a");
    expect(kfContent).not.toContain("现代服装");
    expect(kfContent).toContain("NanoBanana");
    expect(kfContent).toContain("nanobanana");
    expect(kfContent).toContain("画布上传对话");
    expect(kfContent).toContain("画布对话直接生成");

    // Midjourney 未配 stylize 时不写死 --stylize 200；配置 stylize 时输出
    const tree = await buildContentTree(projectRoot);
    const index = await loadMaterialIndex(projectRoot);
    const shot7a = tree.shots.find((s) => s.shotId === "shot-007a")!;
    const mjNoStylize = renderStep4File(shot7a, shot7a.storyboards[0]!.relPath, "keyframe-01", "midjourney", index, {
      aspectRatio: "21:9"
    })!;
    expect(mjNoStylize).toContain("--v 8.2 --ar 21:9 --style raw");
    expect(mjNoStylize).not.toContain("--stylize");

    const mjWithStylize = renderStep4File(shot7a, shot7a.storyboards[0]!.relPath, "keyframe-01", "midjourney", index, {
      aspectRatio: "21:9",
      stylize: 150
    })!;
    expect(mjWithStylize).toContain("--stylize 150");

    // Step 5 无素材也无关键帧时素材上传顺序为「无额外参考素材」
    const step5_008 = dispatchSection(
      await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8"),
      "shot-008"
    );
    expect(step5_008).toContain("| 素材上传顺序 | 无额外参考素材 |");

    // ShotGraph 包含 shot-007a
    const graph = await buildShotGraph(projectRoot);
    expect(graph.shots.map((s) => s.id)).toEqual(["shot-007", "shot-007a", "shot-008"]);
  });

  it("supports single_file_shot mode, backward-compatible hash placement, and jianying EDL generation", async () => {
    // 哈希兼容首行与末行
    const oldStamped = "<!-- avw:auto:hash=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef -->\n# 标题\n";
    expect(readGeneratedFileHash(oldStamped)).toBe("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
    expect(stripGeneratedFileHash(oldStamped)).toBe("# 标题\n");

    const newStamped = stampGeneratedFile("# 标题\n内容");
    expect(newStamped.startsWith("# 标题")).toBe(true);
    expect(readGeneratedFileHash(newStamped)).toMatch(/^[0-9a-f]{64}$/u);
    expect(stripGeneratedFileHash(newStamped)).toBe("# 标题\n内容\n");

    const projectRoot = await makeTempProject(`pack: official-ai-video
ide: codex
aspect_ratio: "21:9"
platforms:
  image:
    default: none
  video:
    default: seedance
    model: Seedance 2.5
workflow:
  enhanced_flow:
    enabled: true
  single_file_shot: true
content:
  format_version: 1
`);
    await seedMinimalTree(projectRoot);
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.ensureDir(groupDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      [
        "# 场 001 总览",
        "",
        "## 这一场讲什么",
        "正月初七日期小字由后期剪辑叠加；接回片头回头由用户在剪映里直接剪辑拼贴，不让模型生成。",
        "",
        "<!-- avw:auto:start name=场镜头组表 --><!-- avw:auto:end name=场镜头组表 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(groupDir, "00_镜头组总览.md"),
      "# 镜头组 001\n\n<!-- avw:auto:start name=组镜头表 --><!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(groupDir, "镜头-001_单文件测试.md"),
      [
        "# 镜头 001：单文件测试",
        "",
        "- 观看顺序：1",
        "- 目标时长：12 秒",
        "",
        "## 一、分镜段落",
        "",
        "### 分镜 1",
        "- **本段摘要**：雪地背影。",
        "```text",
        "镜头1：老陈走在雪路上。无配乐、无字幕。",
        "```",
        "",
        "### 分镜 2",
        "- **本段摘要**：切黑与片名。",
        "```text",
        "镜头2：车窗外雪光掠过。无配乐、无字幕。",
        "```",
        "",
        "## 二、视频提示词边界",
        "",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "以 @老陈三视图 固定人物。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "",
        "## 六、共同要求",
        "- 结尾干脆切黑与浮现片名《南方见》由后期剪辑软件完成。"
      ].join("\n"),
      "utf8"
    );

    // dryRun 不写盘
    const dryRes = await assembleContentTree(projectRoot, { dryRun: true, skipBackup: true });
    expect(dryRes.ok).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, step6EdlRelPath()))).toBe(false);

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.issues.filter((i) => i.code === "content-tree-incomplete")).toHaveLength(0);

    // 单镜文件没有被硬塞入 `镜头段拼装` 自动块，且 05 文件与 EDL 均已生成
    const singleFileText = await fs.readFile(path.join(groupDir, "镜头-001_单文件测试.md"), "utf8");
    expect(singleFileText).not.toContain("avw:auto:start name=镜头段拼装");

    const step5Text = dispatchSection(
      await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8"),
      "shot-001"
    );
    expect(step5Text).toContain("以 @老陈三视图 固定人物。");
    expect(step5Text).toContain("镜头1：老陈走在雪路上。");
    expect(step5Text).toContain("镜头2：车窗外雪光掠过。");

    const edlPath = path.join(projectRoot, step6EdlRelPath());
    expect(await fs.pathExists(edlPath)).toBe(true);
    const edlText = await fs.readFile(edlPath, "utf8");
    expect(edlText).toContain("片段拼贴复用");
    expect(edlText).toContain("黑场/渐亮/切黑");
    expect(edlText).toContain("《南方见》");

    // 幂等性：二次整理无变更
    const res2 = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res2.changes.every((c) => c.kind === "unchanged")).toBe(true);

    // 空项目 EDL 骨架验证 & 实提条目数量验证
    const loadedTree = await buildContentTree(projectRoot);
    const loadedIndex = await loadMaterialIndex(projectRoot);
    const card = buildCanvasExecutionCard(loadedTree.shots[0]!, loadedIndex);
    expect(card.shotId).toBe("shot-001");
    expect(card.uploadSlots).toHaveLength(1);
    expect(card.uploadSlots[0]!.mixedPlaceholder).toBe("{{Mixed 1}}");
    const negs = collectShotNegativeConstraints(loadedTree.shots[0]!, loadedIndex);
    expect(negs.merged).toEqual([]);

    const emptyEdl = renderJianyingEdlMarkdown([]);
    expect(emptyEdl).toContain("暂未在「03_分镜与镜头/」中检测到剪映后期剪辑");
    expect(await extractEdlEntries(projectRoot, loadedTree)).toHaveLength(3);
  });

  it("strips Markdown relative links in EDL descriptions, skips 自定义负面约束 blocks, and resolves 衔接帧 files in _衔接帧/", async () => {
    const projectRoot = await makeTempProject(DEFAULT_CONFIG);
    await seedMinimalTree(projectRoot);

    const transitionDir = path.join(projectRoot, "05_视频生成", "_衔接帧");
    await fs.ensureDir(transitionDir);
    await fs.writeFile(path.join(transitionDir, "镜头006尾帧_衔接帧_v001_c01.png"), "fake-png", "utf8");
    await fs.writeFile(path.join(transitionDir, "镜头008尾帧.jpg"), "fake-jpg", "utf8");

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-007");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场 001\n\n<!-- avw:auto:start name=场镜头组表 --><!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组 001\n\n<!-- avw:auto:start name=组镜头表 --><!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "00_镜头-007.md"),
      [
        "# 镜头 007：衔接帧与链接清洗",
        "- 观看顺序：7",
        "- 目标时长：12 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "起始衔接参考 @镜头006尾帧_衔接帧 与 @镜头008尾帧衔接帧（不绑定 @禁用衔接帧）。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "<!-- avw:manual:start name=自定义负面约束 -->",
        "- 剪映片名误入正面画面",
        "<!-- avw:manual:end name=自定义负面约束 -->",
        "",
        "## 六、共同要求",
        "- 参考 [镜头-006-关键帧-01.md](../../../../04_关键帧生成/00_图片发片提示词总单.md#shot-006-keyframe-01) 在剪映后期剪辑软件中完成叠化。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01",
        "## 一、本段正文",
        "- **本段摘要**：承接尾帧。",
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：承接画面。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);

    // EDL 剥离 4 级相对链接，且跳过自定义负面约束区块
    const edlText = await fs.readFile(path.join(projectRoot, step6EdlRelPath()), "utf8");
    expect(edlText).toContain("参考 镜头-006-关键帧-01.md 在剪映后期剪辑软件中完成叠化");
    expect(edlText).not.toContain("../../../../04_关键帧生成/");
    expect(edlText).not.toContain("剪映片名误入正面画面");

    // Step 5 衔接帧在「参考素材映射」和「画布执行卡」中解析为真实相对链接
    const step5Text = dispatchSection(
      await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8"),
      "shot-007"
    );
    expect(step5Text).toContain("| 参考素材 | @镜头006尾帧_衔接帧、@镜头008尾帧衔接帧 |");
    expect(step5Text).toContain("@镜头006尾帧_衔接帧：[镜头006尾帧_衔接帧_v001_c01.png](./_衔接帧/镜头006尾帧_衔接帧_v001_c01.png)");
    expect(step5Text).toContain("@镜头008尾帧衔接帧：[镜头008尾帧.jpg](./_衔接帧/镜头008尾帧.jpg)");
    const mappingAndCard = step5Text.slice(step5Text.indexOf("#### 参考素材映射"));
    expect(mappingAndCard).not.toContain("@禁用衔接帧");
    expect(step5Text).not.toContain("待绑定本地文件");
  });

  it("never prefixes positive traits or meta headings as 排除： in Step 5 negatives or canvas execution card", async () => {
    const projectRoot = await makeTempProject(DEFAULT_CONFIG);
    await seedMinimalTree(projectRoot);

    const step2Dir = path.join(projectRoot, "02_世界设定");
    await fs.ensureDir(path.join(step2Dir, "角色", "老陈"));
    await fs.ensureDir(path.join(step2Dir, "角色", "小周"));
    await fs.ensureDir(path.join(step2Dir, "场景", "老陈家卧室"));
    await fs.ensureDir(path.join(step2Dir, "场景", "田边孤坟"));
    await fs.ensureDir(path.join(step2Dir, "道具", "旧盘与红白塑料袋"));
    await fs.writeFile(path.join(step2Dir, "角色", "老陈", "老陈_三视图_v001_c08.jpeg"), "fake", "utf8");
    await fs.writeFile(path.join(step2Dir, "角色", "小周", "小周_三视图_v002_c01.jpg"), "fake", "utf8");
    await fs.writeFile(path.join(step2Dir, "场景", "老陈家卧室", "老陈家卧室_场景图_v002_c01.jpg"), "fake", "utf8");
    await fs.writeFile(path.join(step2Dir, "场景", "老陈家卧室", "老陈家卧室_场景图_v002_c02.jpg"), "fake", "utf8");
    await fs.writeFile(path.join(step2Dir, "场景", "田边孤坟", "田边孤坟_场景图_v003_c03.jpg"), "fake", "utf8");
    await fs.writeFile(path.join(step2Dir, "道具", "旧盘与红白塑料袋", "道具-017_旧盘与红白塑料袋_v017_c01.jpg"), "fake", "utf8");

    await fs.writeFile(
      path.join(step2Dir, "角色", "老陈", "00_老陈.md"),
      [
        "# 老陈",
        "- 三视图引用：@老陈三视图",
        "  - @老陈_年长室内居家衫三视图 → [c08](老陈_三视图_v001_c08.jpeg)",
        "- 禁止变化：严禁变成苦情邋遢老人形象；严禁改变国字偏长脸骨相；在同一场连续动作内严禁无故切换夹克/军大衣/羽绒服或突然多出老花镜；左半区参考图虽无头，正片所有镜头必须保持完整头部与对应年龄白发比例。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(step2Dir, "角色", "小周", "00_小周.md"),
      [
        "# 小周",
        "- 三视图引用：@小周三视图",
        "  - @小周_23岁藏青棉服三视图 → [c01](小周_三视图_v002_c01.jpg)",
        "- 禁止变化：清瘦单眼皮北方骨相、直浓眉与左侧颧骨外缘小痣；23 岁与 19 岁严禁变脸或出现现代潮牌 Logo；告别时不能露出任何察觉老陈要离开的眼神。"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(step2Dir, "道具", "旧盘与红白塑料袋", "00_旧盘与红白塑料袋.md"),
      [
        "# 旧盘与红白塑料袋",
        "",
        "| 编号 | 道具名 | 引用标记 | 资产 | 选用边界与注意点 |",
        "| --- | --- | --- | --- | --- |",
        "| 道具-017 | 旧盘与红白塑料袋 | @旧盘与红白塑料袋道具图 | [图](道具-017_旧盘与红白塑料袋_v017_c01.jpg) | **重要纠偏**：剧本第 5 场仅提塑料袋渡河、鲜橘直接摆在雪地上；因此本图**仅拆用塑料袋特征，绝不将旧搪瓷盘带入上坟画面** |"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(step2Dir, "场景", "老陈家卧室", "00_老陈家卧室.md"),
      [
        "# 老陈家卧室",
        "- 场景图引用：@老陈家卧室场景图",
        "  - @老陈家卧室_白天南面场景图 → [c01](老陈家卧室_场景图_v002_c01.jpg)",
        "  - @老陈家卧室_白天西面场景图 → [c02](老陈家卧室_场景图_v002_c02.jpg)",
        "- 画面中必须避免的内容 & 穿帮规避提醒：",
        "  - **西墙镜面人影与衣柜门贴“福”字统一**：严禁复现 `v002_c02`/`v002_c06` 及 `v013_c03` 右镜门内站立人影穿帮；`v011_c01` 误改透明玻璃门；正片衣柜一律按 `v002_c01`～`c08` 双镜门执行。",
        "  - **第 3 场餐桌席位、酒杯与折叠凳避坑**：`v011_c02` 与 `v013_c01`～`c04` 两把折叠圆凳在 `v013` 四图间跳变（`c01`/`c04` 在西南、`c02`/`c03` 在东南）；第 3 场敬酒分镜必须锁定席位，优先采用中近景避开折叠圆凳位置跳变。",
        "  - **南窗台无叶鲜橘、窗霜与第 3 场结尾关灯交接**：`v011_c03` 窗内东端误露花被（正片东端按 `v002_c01` 为搪瓷锅盆），且紧贴屋角不可充当厨房外墙。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(step2Dir, "场景", "田边孤坟", "00_田边孤坟.md"),
      [
        "# 田边孤坟",
        "- 场景图引用：@田边孤坟场景图",
        "  - @田边孤坟_远景侧拍全景场景图 → [c03](田边孤坟_场景图_v003_c03.jpg)",
        "- 画面中必须避免的内容：严禁多座坟头、塑料花/花圈/香烛/多余民俗供品，严禁给橘子误加绿叶。"
      ].join("\n"),
      "utf8"
    );

    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    const shot29Dir = path.join(groupDir, "镜头-029_喝茶");
    const shot22Dir = path.join(groupDir, "镜头-022_烧纸");
    await fs.ensureDir(shot29Dir);
    await fs.ensureDir(shot22Dir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001\n\n<!-- avw:auto:start name=场镜头组表 --><!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(groupDir, "00_镜头组总览.md"),
      "# 镜头组-001\n\n<!-- avw:auto:start name=组镜头表 --><!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );

    await fs.writeFile(
      path.join(shot29Dir, "00_镜头-029_喝茶.md"),
      [
        "# 镜头 029：喝茶",
        "- 观看顺序：29",
        "- 目标时长：15 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "以 @老陈_年长室内居家衫三视图 与 @小周_23岁藏青棉服三视图 固定人物，背景参考 @老陈家卧室_白天西面场景图 与 @老陈家卧室_白天南面场景图。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "## 六、共同要求",
        "- 提交平台时负面约束栏须追加排除：**衣柜右镜门内模糊黑影人像、把大窗户错误画到老陈身后**。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shot29Dir, "分镜-01.md"),
      [
        "# 分镜-01",
        "## 一、本段正文",
        "- **本段摘要**：喝茶聊天。",
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：老陈与小周喝茶。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(shot22Dir, "00_镜头-022_烧纸.md"),
      [
        "# 镜头 022：烧纸",
        "- 观看顺序：22",
        "- 目标时长：14 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "以 @老陈_年长室内居家衫三视图 固定人物，提 @旧盘与红白塑料袋道具图，远景参考 @田边孤坟_远景侧拍全景场景图。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "## 六、共同要求",
        "- 只烧黄纸，不出现香、蜡烛、花圈等其他供品。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shot22Dir, "分镜-01.md"),
      [
        "# 分镜-01",
        "## 一、本段正文",
        "- **本段摘要**：雪地放橘烧纸。",
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：雪地烧纸。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);

    const step5Sheet = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    const step5_29 = dispatchSection(step5Sheet, "shot-029");
    // 绝不把正面相貌、保留规则、元标签小标题或跨版本 v013/v011 说明塞进负面约束或画布执行卡
    for (const forbidden of [
      "清瘦单眼皮北方骨相",
      "直浓眉与左侧颧骨外缘小痣",
      "左半区参考图虽无头",
      "正片所有镜头必须保持完整头部",
      "西墙镜面人影与衣柜门贴“福”字统一",
      "第 3 场餐桌席位、酒杯与折叠凳避坑",
      "南窗台无叶鲜橘、窗霜与第 3 场结尾关灯交接",
      "折叠圆凳位置跳变",
      "不可充当厨房外墙"
    ]) {
      expect(step5_29).not.toContain(forbidden);
    }
    // 真正负面约束必须保留，且已含禁止词的句子不再机械叠加 `排除：`
    expect(step5_29).toContain("- 排除：衣柜右镜门内模糊黑影人像");
    expect(step5_29).toContain("- 排除：把大窗户错误画到老陈身后");
    expect(step5_29).toContain("- 严禁变成苦情邋遢老人形象");
    expect(step5_29).toContain("- 在同一场连续动作内严禁无故切换夹克/军大衣/羽绒服或突然多出老花镜");
    expect(step5_29).not.toContain("排除：在同一场连续动作内严禁");
    expect(step5_29).toContain("- 23 岁与 19 岁严禁变脸或出现现代潮牌 Logo");
    expect(step5_29).not.toContain("排除：23 岁与 19 岁严禁");
    expect(step5_29).toContain("- 告别时不能露出任何察觉老陈要离开的眼神");
    expect(step5_29).not.toContain("排除：告别时不能露出");
    expect(step5_29).toContain("- 严禁复现 v002_c02/v002_c06 及 v013_c03 右镜门内站立人影穿帮");

    const step5_22 = dispatchSection(step5Sheet, "shot-022");
    for (const forbidden of [
      "剧本第 5 场仅提塑料袋渡河",
      "鲜橘直接摆在雪地上",
      "因此本图仅拆用塑料袋特征",
      "左半区参考图虽无头",
      "正片所有镜头必须保持完整头部"
    ]) {
      expect(step5_22).not.toContain(forbidden);
    }
    expect(step5_22).toContain("- 只烧黄纸，不出现香、蜡烛、花圈等其他供品");
    expect(step5_22).not.toContain("排除：只烧黄纸");
    expect(step5_22).toContain("- 绝不将旧搪瓷盘带入上坟画面");
    expect(step5_22).not.toContain("排除：绝不将旧搪瓷盘");
    expect(step5_22).toContain("- 严禁多座坟头");
    expect(step5_22).toContain("- 排除：塑料花/花圈/香烛/多余民俗供品");
    expect(step5_22).toContain("- 严禁给橘子误加绿叶");
  });

  it("filters noisy table rows, metadata blockquotes, filename 叠化, and keyframe reuse from Jianying EDL while deduplicating across overview and shot files", async () => {
    const projectRoot = await makeTempProject(DEFAULT_CONFIG);
    await seedMinimalTree(projectRoot);

    const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-002_叠化与收尾");
    const groupDir = path.join(sceneDir, "镜头组-004_东屋备药与三年叠化");
    const shot07Dir = path.join(groupDir, "镜头-007_同机位叠化空屋与冰箱嗡鸣");
    const shot34Dir = path.join(groupDir, "镜头-034_车厢掰橘与雪光掠面");
    await fs.ensureDir(shot07Dir);
    await fs.ensureDir(shot34Dir);

    await fs.writeFile(
      path.join(sceneDir, "00_场总览.md"),
      [
        "# 场 002 总览",
        "",
        "## 这一场讲什么",
        "承接前场冲茶声（“正月初七”日期小字由后期剪辑叠加），屋外冷风掠过老屋窗棂，屋里静悄悄的。就在走向炕边的途中，同桌面机位叠化至三年后的今冬白天。末尾窗外雪光掠过他的脸（切黑与片名《南方见》由后期剪辑完成）。",
        "",
        "## 内容顺序",
        "2. **镜头组-004（东屋备药与三年叠化，2 个镜头）**：",
        "- `镜头-007`（3 段 / 12 秒）：承接跨三年同机位叠化。",
        "",
        "## 目前状态",
        "- [x] Step 3 已完成剪映接回头去生成升级",
        "",
        "<!-- avw:auto:start name=场镜头组表 --><!-- avw:auto:end name=场镜头组表 -->"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(groupDir, "00_镜头组总览.md"),
      [
        "# 镜头组 004：东屋备药与三年叠化",
        "",
        "## 这一组讲什么",
        "同桌面机位叠化至三年后的今冬白天。",
        "",
        "## 进入与结束状态",
        "- **离开这一组时（全片收尾）的状态**：定格后切黑与片名《南方见》由后期剪辑完成。",
        "",
        "## 必须衔接的地方",
        "- **跨天晨光过渡**：`镜头-034` 窗台天亮过渡（“次日上午”小字由后期剪辑叠加）。",
        "",
        "<!-- avw:auto:start name=组镜头表 --><!-- avw:auto:end name=组镜头表 -->"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(shot07Dir, "00_镜头-007_同机位叠化空屋与冰箱嗡鸣.md"),
      [
        "# 镜头 007：同机位叠化空屋与冰箱嗡鸣",
        "> 这一镜讲什么：同机位叠化空屋。",
        "> 目标时长：12 秒 ｜ 当前结果：Step 3 已按同机位叠化配对完成",
        "- 观看顺序：7",
        "- 目标时长：12 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "镜头1：空桌面。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "## 四、参考图与当前结果",
        "| 用途 | 说明 | 路径 | 状态 |",
        "| --- | --- | --- | --- |",
        "| 本镜关键帧 01 | 空桌 | [镜头-007-关键帧-01.md](../../../../04_图片提示词/场-002_叠化与收尾/镜头组-004_东屋备药与三年叠化/镜头-007-关键帧-01.md) | 已选点 |"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shot07Dir, "分镜-01.md"),
      [
        "# 分镜-01：空桌",
        "> 所属镜头：[00_镜头-007_同机位叠化空屋与冰箱嗡鸣.md](00_镜头-007_同机位叠化空屋与冰箱嗡鸣.md) ｜ 顺序：第 1 段 / 共 2 段",
        "## 一、本段正文",
        "- **拍法**：绝对静止的固定桌面机位空镜，首段承接后期剪辑与 `镜头-006 / 分镜-03` 的同机位叠化。",
        "- **与前后衔接**：以同桌面机位光学叠化承接上一镜（`镜头-006 / 分镜-03`）；静置四秒余后顺切 `分镜-02`。",
        "## 二、关键帧",
        "> 本段没有单独关键帧：与 `分镜-01` 完全同机位，直接复用 `关键帧 01` 建立的空间，由视频模型完成微表情变化。",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：空桌面。无配乐、无字幕。",
        "```",
        "## 四、参考图与本段结果",
        "| 本段关键帧 | 关键帧 01 | [镜头-007-关键帧-01.md](../../../../04_图片提示词/场-002_叠化与收尾/镜头组-004_东屋备药与三年叠化/镜头-007-关键帧-01.md) | 已选点 |",
        "## 五、对应剧本、必要设定与前后衔接",
        "- 剧本：[剧本.md](../../../../01_概念策划/剧本.md)（含同机位叠化起点）",
        "- 进入本段的状态：由 006 尾帧叠化进入今冬空屋。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shot07Dir, "分镜-02.md"),
      [
        "# 分镜-02：外屋冰箱",
        "> 所属镜头：[00_镜头-007_同机位叠化空屋与冰箱嗡鸣.md](00_镜头-007_同机位叠化空屋与冰箱嗡鸣.md) ｜ 顺序：第 2 段 / 共 2 段",
        "## 一、本段正文",
        "- **本段摘要**：冰箱嗡鸣。",
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        "镜头2：外屋冰箱。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    await fs.writeFile(
      path.join(shot34Dir, "00_镜头-034_车厢掰橘与雪光掠面.md"),
      [
        "# 镜头 034：车厢掰橘与雪光掠面",
        "- 观看顺序：34",
        "- 目标时长：14 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "镜头1：车厢雪光。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "## 六、共同要求与生成设置",
        "- `分镜-01` 正向提示词严禁写入含“泪”字否定表达；结尾干脆切黑与浮现片名《南方见》由后期剪辑软件完成。",
        "- 剧本中的“次日上午”素白小字由后期剪辑软件添加，提示词中绝不写入任何文字要求。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shot34Dir, "分镜-01.md"),
      [
        "# 分镜-01：雪光掠面",
        "## 一、本段正文",
        "- **拍法**：固定面部近景（结尾干脆切黑与浮现片名《南方见》由后期剪辑软件完成）。",
        "- **与前后衔接**：平稳收住，交给后期剪辑切黑出片名。",
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：车厢雪光掠过他的脸。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const tree = await buildContentTree(projectRoot);
    const entries = await extractEdlEntries(projectRoot, tree);
    const edlMd = renderJianyingEdlMarkdown(entries);

    // 精确应只保留 4 条高信号条目：shot-007 叠化 + shot-007 正月初七（场总览独有字幕）+ shot-034 切黑片名 + shot-034 次日上午（与镜头组总览去重）
    expect(entries).toHaveLength(4);
    expect(edlMd).toContain("以同桌面机位光学叠化承接上一镜");
    expect(edlMd).toContain("正月初七");
    expect(edlMd).toContain("结尾干脆切黑与浮现片名《南方见》由后期剪辑软件完成");
    expect(edlMd).toContain("剧本中的“次日上午”素白小字由后期剪辑软件添加");
    // 噪声全灭
    expect(edlMd).not.toContain("本段关键帧");
    expect(edlMd).not.toContain("本镜关键帧");
    expect(edlMd).not.toContain("所属镜头");
    expect(edlMd).not.toContain("复用 关键帧 01");
    expect(edlMd).not.toContain("[x] Step 3");
    expect(edlMd).not.toContain("镜头组-004（东屋备药与三年叠化");
    expect(edlMd).not.toContain("进入本段的状态");
    expect(edlMd).not.toContain("目标时长");
    expect(edlMd).not.toContain("严禁写入含“泪”字否定表达");
    // 镜头-034 切黑片名与次日上午各只出现 1 条（明细表 1 次 + 核对清单 1 次 = 2 次）
    expect(edlMd.match(/《南方见》/gu)?.length).toBe(2);
    expect(edlMd.match(/次日上午/gu)?.length).toBe(2);
  });

  it("accepts both 00_镜头-NNN.md and 00_<dirName>.md shot summaries and fails content check when summary is missing (H1)", async () => {
    const projectRoot = await makeTempProject(DEFAULT_CONFIG);
    await seedMinimalTree(projectRoot);

    const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_渡口");
    const groupDir = path.join(sceneDir, "镜头组-001_码头");
    const shot1Dir = path.join(groupDir, "镜头-001_黄昏石阶回头");
    const shot2Dir = path.join(groupDir, "镜头-002_晨雾过江");
    await fs.ensureDir(shot1Dir);
    await fs.ensureDir(shot2Dir);

    await fs.writeFile(
      path.join(sceneDir, "00_场总览.md"),
      "# 场-001\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(groupDir, "00_镜头组总览.md"),
      "# 镜头组-001\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );

    const makeShotSummary = (num: string, title: string, order: number): string =>
      [
        `# 镜头 ${num}：${title}`,
        `- 观看顺序：${order}`,
        "- 目标时长：12 秒",
        "<!-- avw:auto:start name=分镜速览 -->",
        "<!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 -->",
        "<!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "```text",
        "写实纪实镜头。",
        "```",
        "<!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 -->",
        "<!-- avw:auto:end name=镜头段拼装 -->"
      ].join("\n");

    const makeSb = (body: string): string =>
      [
        "# 分镜-01",
        "## 一、本段正文",
        `- 本段摘要：${body}`,
        "## 二、关键帧",
        "> 无",
        "## 三、视频提示词片段",
        "```text",
        `镜头1：${body}。无配乐、无字幕。`,
        "```"
      ].join("\n");

    // 镜头-001 用文档约定的短名 `00_镜头-001.md`，镜头-002 用带短标题名 `00_镜头-002_晨雾过江.md`
    await fs.writeFile(path.join(shot1Dir, "00_镜头-001.md"), makeShotSummary("001", "黄昏石阶回头", 1), "utf8");
    await fs.writeFile(path.join(shot1Dir, "分镜-01.md"), makeSb("老周在石阶上回头"), "utf8");
    await fs.writeFile(path.join(shot2Dir, "00_镜头-002_晨雾过江.md"), makeShotSummary("002", "晨雾过江", 2), "utf8");
    await fs.writeFile(path.join(shot2Dir, "分镜-01.md"), makeSb("木渡船驶入江雾"), "utf8");

    const tree = await buildContentTree(projectRoot);
    expect(tree.issues).toEqual([]);
    expect(tree.shots.map((s) => path.posix.basename(s.relPath))).toEqual([
      "00_镜头-001.md",
      "00_镜头-002_晨雾过江.md"
    ]);

    const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(assembled.ok).toBe(true);
    const checked = await checkContentConsistency(projectRoot);
    expect(checked.issues).toEqual([]);

    // 删掉镜头汇总文件后，content check 必须报 content-tree-incomplete（非零失败）
    await fs.unlink(path.join(shot1Dir, "00_镜头-001.md"));
    const brokenCheck = await checkContentConsistency(projectRoot);
    expect(brokenCheck.issues.some((i) => i.code === "content-tree-incomplete")).toBe(true);
  });

  it("supports backtick Step 2 tokens, parenthesized avoid labels, prop table paths, canvas self-gen keyframes, top-of-file EDL filter, and on_demand overview polish (H2, M2, M4, M5, M6, L4)", async () => {
    const config = [
      "pack: official-ai-video",
      "ide: codex",
      "aspect_ratio: \"21:9\"",
      "platforms:",
      "  image:",
      "    default: gpt-image-2",
      "  video:",
      "    default: seedance",
      "    model: Seedance 2.5",
      "    max_shot_seconds: 30",
      "workflow:",
      "  enhanced_flow:",
      "    enabled: true",
      "  keyframe_mode: on_demand",
      "content:",
      "  format_version: 1"
    ].join("\n");
    const projectRoot = await makeTempProject(config);
    await seedMinimalTree(projectRoot);

    const roleImg = path.join(projectRoot, "02_世界设定/角色/老周/老周_三视图_v001_c01.png");
    const sceneImg = path.join(projectRoot, "02_世界设定/场景/老渡口码头/老渡口码头_场景图_v001_c01.png");
    const propImg1 = path.join(projectRoot, "02_世界设定/道具/旧铁皮手电筒/旧铁皮手电筒_道具图_v001_c01.png");
    const propImg2 = path.join(projectRoot, "02_世界设定/道具/铁链挂锁/铁链挂锁_道具图_v001_c01.png");
    for (const p of [roleImg, sceneImg, propImg1, propImg2]) {
      await fs.ensureDir(path.dirname(p));
      await fs.writeFile(p, "fake-png", "utf8");
    }

    const roleMd = [
      "# 老周",
      "## 模板提示",
      "- `` `@角色名_日常装束三视图` `` → `角色示例.png`",
      "- 主角色：是",
      "- 三视图引用：@老周三视图",
      "- 多装束参考映射：",
      "  - `@老周_江边深蓝外套三视图` → `老周_三视图_v001_c01.png`",
      "- 画面中必须避免的内容（参考图已知瑕疵，透传至 Step 5 负面约束）：严禁出现现代墨镜与塑料反光；禁止过度磨皮。"
    ].join("\n");
    const sceneMd = [
      "# 老渡口码头",
      "- 需要场景图：是",
      "- 场景图引用：@老渡口码头场景图",
      "- 多机位参考映射：",
      "  - `@老渡口码头_黄昏石阶场景图` → `老渡口码头_场景图_v001_c01.png`",
      "- 画面中必须避免的内容（含参考图已知瑕疵，透传至 Step 5 负面约束）：排除：岸边多余现代广告牌；禁止出现霓虹招牌。"
    ].join("\n");
    const propMd1 = [
      "# 旧铁皮手电筒",
      "| 编号 | 道具名称 | 所属 | 需要道具图 | 道具图引用标记 | 描述 | 参考图相对路径或预留槽位 | 画面中必须避免的内容（已知瑕疵） |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| 道具-001 | 旧铁皮手电筒 | 老周 | 是 | @旧铁皮手电筒道具图 | 圆柱镀锌铁皮 | 旧铁皮手电筒_道具图_v001_c01.png | 禁止变成现代 LED 强光战术手电 |"
    ].join("\n");
    const propMd2 = [
      "# 铁链挂锁",
      "| 编号 | 道具名称 | 所属 | 需要道具图 | 道具图引用标记 | 描述 | 参考图相对路径或预留槽位 | 画面中必须避免的内容（已知瑕疵） |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| 道具-002 | 铁链挂锁 | 老渡口 | 是 | `@铁链挂锁_道具图` | 粗环锈迹铁链 | [铁链挂锁](铁链挂锁_道具图_v001_c01.png) | 禁止出现现代密码锁或亮银不锈钢链 |"
    ].join("\n");

    const roleRel = "02_世界设定/角色/老周/00_老周.md";
    const sceneRel = "02_世界设定/场景/老渡口码头/00_老渡口码头.md";
    const propRel1 = "02_世界设定/道具/旧铁皮手电筒/00_旧铁皮手电筒.md";
    const propRel2 = "02_世界设定/道具/铁链挂锁/00_铁链挂锁.md";
    await fs.writeFile(path.join(projectRoot, roleRel), roleMd, "utf8");
    await fs.writeFile(path.join(projectRoot, sceneRel), sceneMd, "utf8");
    await fs.writeFile(path.join(projectRoot, propRel1), propMd1, "utf8");
    await fs.writeFile(path.join(projectRoot, propRel2), propMd2, "utf8");

    // H2 & M4 直接验证解析函数
    const declaredRoles = declaredReferenceAssetTokens(roleMd, { relPath: roleRel }).map((t) => t.token);
    expect(declaredRoles).toContain("@老周_江边深蓝外套三视图");
    expect(declaredRoles).not.toContain("@角色名_日常装束三视图");
    const propLinks1 = extractDeclaredTokenFileLinks(propMd1, propRel1);
    const propLinks2 = extractDeclaredTokenFileLinks(propMd2, propRel2);
    expect(propLinks1.get("@旧铁皮手电筒道具图")).toBe("02_世界设定/道具/旧铁皮手电筒/旧铁皮手电筒_道具图_v001_c01.png");
    expect(propLinks2.get("@铁链挂锁_道具图")).toBe("02_世界设定/道具/铁链挂锁/铁链挂锁_道具图_v001_c01.png");

    // 搭内容树：含 M6 顶部 blockquote、M5 按需自生关键帧、L4 重复观看顺序与 on_demand 0 关键帧
    const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_渡口");
    const groupDir = path.join(sceneDir, "镜头组-001_码头");
    const s1 = path.join(groupDir, "镜头-001_石阶");
    const s2 = path.join(groupDir, "镜头-002_过江");
    const s2a = path.join(groupDir, "镜头-002a_锁船");
    const s3 = path.join(groupDir, "镜头-003_收尾");
    for (const d of [s1, s2, s2a, s3]) await fs.ensureDir(d);

    await fs.writeFile(
      path.join(sceneDir, "00_场总览.md"),
      [
        "# 场-001：渡口",
        "> 一场戏的入口：记录开场过江以及片尾剪映呼应安排。",
        "",
        "## 镜头组",
        "<!-- avw:auto:start name=场镜头组表 -->",
        "<!-- avw:auto:end name=场镜头组表 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(groupDir, "00_镜头组总览.md"),
      [
        "# 镜头组-001",
        "> 这一组的入口：说明本组剪映衔接背景。",
        "",
        "## 镜头",
        "<!-- avw:auto:start name=组镜头表 -->",
        "<!-- avw:auto:end name=组镜头表 -->"
      ].join("\n"),
      "utf8"
    );

    const writeShot = async (
      dir: string,
      fileName: string,
      title: string,
      order: number,
      frontPrompt: string,
      sbContent: string,
      commonReq = ""
    ) => {
      await fs.writeFile(
        path.join(dir, fileName),
        [
          `# ${title}`,
          `- 观看顺序：${order}`,
          "- 目标时长：12 秒",
          "<!-- avw:auto:start name=分镜速览 -->",
          "<!-- avw:auto:end name=分镜速览 -->",
          "<!-- avw:auto:start name=图片提示词 -->",
          "<!-- avw:auto:end name=图片提示词 -->",
          "<!-- avw:manual:start name=视频提示词前段 -->",
          "```text",
          frontPrompt,
          "```",
          "<!-- avw:manual:end name=视频提示词前段 -->",
          "<!-- avw:auto:start name=镜头段拼装 -->",
          "<!-- avw:auto:end name=镜头段拼装 -->",
          ...(commonReq ? ["", "## 六、共同要求", commonReq] : [])
        ].join("\n"),
        "utf8"
      );
      await fs.writeFile(path.join(dir, "分镜-01.md"), sbContent, "utf8");
    };

    await writeShot(
      s1,
      "00_镜头-001.md",
      "镜头 001：石阶",
      1,
      "主体1参考 @老周_江边深蓝外套三视图 ，场景参考 @老渡口码头_黄昏石阶场景图 ，手持参考 @旧铁皮手电筒道具图 。",
      "# 分镜-01\n## 一、本段正文\n- 本段摘要：老周提手电筒走下石阶。\n## 二、关键帧\n> 无\n## 三、视频提示词片段\n```text\n镜头1：老周走下石阶。无配乐、无字幕。\n```"
    );
    await writeShot(
      s2,
      "00_镜头-002.md",
      "镜头 002：过江",
      2,
      "主体1参考 @老周_江边深蓝外套三视图 ，场景参考 @老渡口码头_黄昏石阶场景图 。",
      [
        "# 分镜-01",
        "## 一、本段正文",
        "- 本段摘要：木渡船驶入江心薄雾。",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 01",
        "- 关键时刻：清晨木渡船驶离岸边进入雾气江心（画布对话自生 / 按需占位）",
        "- 选择理由：由画布对话直接生成起始帧",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：渡船滑入薄雾江面。无配乐、无字幕。",
        "```"
      ].join("\n")
    );
    await writeShot(
      s2a,
      "00_镜头-002a.md",
      "镜头 002a：锁船",
      3,
      "主体1参考 @老周_江边深蓝外套三视图 ，道具参考 @铁链挂锁_道具图 。",
      "# 分镜-01\n## 一、本段正文\n- 本段摘要：老周锁紧铁链挂锁。\n## 二、关键帧\n> 无\n## 三、视频提示词片段\n```text\n镜头1：老周扣紧挂锁。无配乐、无字幕。\n```"
    );
    await writeShot(
      s3,
      "00_镜头-003.md",
      "镜头 003：收尾",
      3,
      "主体1参考 @老周_江边深蓝外套三视图 。",
      "# 分镜-01\n## 一、本段正文\n- 本段摘要：江面渐暗。\n## 二、关键帧\n> 无\n## 三、视频提示词片段\n```text\n镜头1：江面暮色沉静。无配乐、无字幕。\n```",
      "- 片尾切黑加片名大字《渡口最后一班船》由剪映后期制作。"
    );

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);

    const step5Sheet = await fs.readFile(path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"), "utf8");
    const v1 = dispatchSection(step5Sheet, "shot-001");
    const v2 = dispatchSection(step5Sheet, "shot-002");
    const v2a = dispatchSection(step5Sheet, "shot-002a");

    // H2 + M2: 带括号注释的 Step 2 负面项与道具表负面列全部透传
    expect(v1).toContain("严禁出现现代墨镜与塑料反光");
    expect(v1).toContain("排除：岸边多余现代广告牌");
    expect(v1).toContain("禁止变成现代 LED 强光战术手电");
    expect(v2a).toContain("禁止出现现代密码锁或亮银不锈钢链");

    // M4: 画布执行卡解析出道具本地路径，不出现 待绑定本地文件
    expect(v1).toContain("[旧铁皮手电筒_道具图_v001_c01.png](../02_世界设定/道具/旧铁皮手电筒/旧铁皮手电筒_道具图_v001_c01.png)");
    expect(v1).not.toContain("待绑定本地文件");
    expect(v2a).toContain("[铁链挂锁_道具图_v001_c01.png](../02_世界设定/道具/铁链挂锁/铁链挂锁_道具图_v001_c01.png)");
    expect(v2a).not.toContain("待绑定本地文件");

    // M5: 画布执行卡准确填充「画布对话自生关键帧」
    expect(v2).toContain("- **画布对话自生关键帧**：镜头-002 关键帧 01（对应分镜 1）：由画布对话直接生成");
    expect(v2).not.toContain("- **画布对话自生关键帧**：无");

    // M6: EDL 不抓取场/组总览顶部 `> 一场戏的入口` / `> 这一组的入口`
    const edl = await fs.readFile(path.join(projectRoot, step6EdlRelPath()), "utf8");
    expect(edl).not.toContain("一场戏的入口");
    expect(edl).not.toContain("这一组的入口");
    expect(edl).toContain("《渡口最后一班船》");

    // L4: on_demand 下不唠叨「没有关键帧」，重复观看顺序 3 自动排为 1, 2, 3, 4
    const shotTable = await fs.readFile(path.join(projectRoot, "03_分镜与镜头/00_镜头总表.md"), "utf8");
    expect(shotTable).not.toContain("没有关键帧");
    expect(shotTable).toContain("| 1 | 镜头-001 |");
    expect(shotTable).toContain("| 2 | 镜头-002 |");
    expect(shotTable).toContain("| 3 | 镜头-002a |");
    expect(shotTable).toContain("| 4 | 镜头-003 |");
  });

  it("renders dedicated OpenAI image platform block without LibTV fallback while preserving gpt-image-2 (U-098)", async () => {
    const projectRoot = await makeTempProject(`pack: official-ai-video
ide: codex
aspect_ratio: "16:9"
platforms:
  image:
    default: openai
    model: gpt-image-1.5
  video:
    default: seedance
workflow:
  enhanced_flow:
    enabled: true
content:
  format_version: 1
`);
    await seedMinimalTree(projectRoot);
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001\n\n<!-- avw:auto:start name=场镜头组表 --><!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001\n\n<!-- avw:auto:start name=组镜头表 --><!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头 001：晨雾入场",
        "- 观看顺序：1",
        "- 目标时长：10 秒",
        "<!-- avw:auto:start name=分镜速览 --><!-- avw:auto:end name=分镜速览 -->",
        "<!-- avw:auto:start name=图片提示词 --><!-- avw:auto:end name=图片提示词 -->",
        "<!-- avw:manual:start name=视频提示词前段 --><!-- avw:manual:end name=视频提示词前段 -->",
        "<!-- avw:auto:start name=镜头段拼装 --><!-- avw:auto:end name=镜头段拼装 -->",
        "<!-- avw:manual:start name=视频提示词后段 --><!-- avw:manual:end name=视频提示词后段 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：入场",
        "## 一、本段正文",
        "- **本段摘要**：清晨薄雾。",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：清晨薄雾推门一刻",
        "```text",
        "中景，木门轻推，晨光洒进桌面。避免：现代广告牌。",
        "```",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：中景，木门轻推，晨光洒进桌面。无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const res = await assembleContentTree(projectRoot, { skipBackup: true });
    expect(res.ok).toBe(true);
    const sheet = await fs.readFile(path.join(projectRoot, "04_关键帧生成/00_图片发片提示词总单.md"), "utf8");
    expect(sheet).toContain("默认图片平台：OpenAI（`openai`）");
    const section = dispatchSection(sheet, "shot-001");
    expect(section).toContain("| 图片平台 | openai |");
    expect(section).toContain("| 平台显示名 | OpenAI |");
    expect(section).toContain("| 模型 | gpt-image-1.5 |");
    expect(section).toContain("platform=openai; model=gpt-image-1.5; aspect=16:9");
    expect(section).not.toContain("GPT Image 2");
    expect(section).not.toContain("lib-image-2");

    // Verify explicit gpt-image-2 still emits GPT Image 2 (LibTV) / lib-image-2
    const tree = await buildContentTree(projectRoot);
    const index = await loadMaterialIndex(projectRoot);
    const shot = tree.shots[0]!;
    const gptImage2 = renderStep4File(shot, shot.storyboards[0]!.relPath, "keyframe-01", "gpt-image-2", index, {
      aspectRatio: "16:9"
    })!;
    expect(gptImage2).toContain("| 图片平台 | GPT Image 2（LibTV） |");
    expect(gptImage2).toContain("gpt-image-2（LibTV 接口名 lib-image-2）");
    expect(gptImage2).toContain("model=gpt-image-2; lib-image-2; aspect=16:9");
  });
});
