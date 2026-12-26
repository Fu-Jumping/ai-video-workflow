import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { parseShotDocument, parseStoryboardDocument } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { renderJianyingEdlMarkdown } from "../src/lib/jianying-edl.js";
import { extractReferenceAssets, findMissingCharacterTriViews, findMissingSceneReferenceImages } from "../src/lib/reference-assets.js";
import { verifyProject } from "../src/lib/verify.js";

/**
 * Template compliance guards: the official templates must never drift away from the checker
 * contracts ("fill-in from template then verify" must pass). Both test rounds found issues of
 * exactly this class: a template self-check containing literal `@xx三视图` placeholders was read
 * as a real reference asset, and Step 2 templates used a nested heading structure the checker
 * does not support.
 */

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const packTemplatesRoot = path.join(repoRoot, "packs", "official-ai-video", "templates");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("template compliance", () => {
  test("Step 4 template matches renderStep4Section structure and contains no literal reference placeholders", async () => {
    const template = await fs.readFile(path.join(packTemplatesRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    expect(template).not.toMatch(/@[^@\s，。、；;：:（）()【】\[\]<>《》"'`]+?(三视图|场景图)/u);
    expect(template).not.toContain("## 中文自检");
    expect(template).not.toContain("清晨前的邀请");
    expect(template).not.toContain("不能只写 `001`");
    for (const heading of [
      "## 关键帧发片清单",
      "### 镜头-001 关键帧 01：",
      "#### 快速导读",
      "#### 维护元信息",
      "#### 中文完整版本",
      "#### 可复制提示词",
      "#### 负面约束",
      "#### 平台执行参数",
      "#### 参考资产与目标存放目录",
      "#### 关键帧预览"
    ]) {
      expect(template).toContain(heading);
    }
    expect(template).toContain("| 项目 | 值 |");
    expect(template).toContain("openai");
  });

  test("Step 5 and Step 6 EDL templates match renderStep5Section and renderJianyingEdlMarkdown structure", async () => {
    const step5 = await fs.readFile(path.join(packTemplatesRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(step5).not.toContain("#### 自检");
    expect(step5).not.toContain("清晨前的邀请");
    expect(step5).not.toMatch(/硬上限\s*30\s*秒|最高\s*30\s*秒/u);
    for (const heading of [
      "## 镜头视频发片清单",
      "#### 元信息",
      "#### 可复制提示词",
      "#### 负面约束",
      "#### 平台执行设置",
      "#### 参考素材映射",
      "#### 画布执行卡",
      "#### 镜头视频预览"
    ]) {
      expect(step5).toContain(heading);
    }
    expect(step5).toContain("| 项目 | 值 |");
    expect(step5).toContain("| 默认视频平台 |");

    const edlTemplate = await fs.readFile(path.join(packTemplatesRoot, "06_执行计划", "03_剪映后期剪辑清单.md"), "utf8");
    const renderedEmptyEdl = renderJianyingEdlMarkdown([]);
    for (const heading of ["# 剪映后期剪辑清单（EDL）", "## 汇总概览", "## 后期剪辑明细表", "## 剪映核对清单"]) {
      expect(renderedEmptyEdl).toContain(heading);
      expect(edlTemplate).toContain(heading);
    }
    expect(edlTemplate).toContain("| 观看顺序 | 场 | 镜头 | 类别 | 后期处理说明 | 来源 |");
  });

  test("Step 4/5 top-level templates are marked as reference templates, not execution files", async () => {
    for (const templateRelPath of [
      path.join("04_关键帧生成", "00_图片发片提示词总单.md"),
      path.join("05_视频生成", "00_视频发片提示词总单.md")
    ]) {
      const template = await fs.readFile(path.join(packTemplatesRoot, templateRelPath), "utf8");
      expect(template).toContain("参考模板，不是执行文件");
      expect(template).toContain("content assemble");
    }
  });

  test("storyboard template explains how gpt-image-2 handles the second prompt segment", async () => {
    const storyboard = await fs.readFile(
      path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN.md"),
      "utf8"
    );
    expect(storyboard).toContain("删掉这一整段");
    expect(storyboard).toContain("不要用英文另写第二段");
  });

  test("Step 1 script template declares the by-scene contract and stays placeholder-only", async () => {
    const script = await fs.readFile(path.join(packTemplatesRoot, "01_概念策划", "剧本.md"), "utf8");
    expect(script).toContain("剧本模板");
    expect(script).toContain("## 文件用途");
    expect(script).toContain("## 使用方式");
    expect(script).toContain("## 第 1 场");
    expect(script).toMatch(/<[^>\n]+>/u);
    // 只允许相对路径：不得出现盘符、file:// 或 vscode://。
    expect(script).not.toMatch(/[A-Za-z]:[\\/]|file:\/\/|vscode:\/\//u);
  });

  test("reference asset extraction ignores self-check sections with literal placeholders", async () => {
    const content = [
      "## 中文完整版本",
      "",
      "参考 @测试角色三视图。",
      "",
      "## 中文自检",
      "",
      "- [ ] 已携带 Step 3 声明的全部 `@xx三视图` / `@xx场景图`。"
    ].join("\n");
    const assets = extractReferenceAssets(content);
    expect(assets.map((asset) => asset.token)).toEqual(["@测试角色三视图"]);
  });

  test("Step 2 D64 per-entity templates and overview table match renderSettingOverview contract", async () => {
    const overview = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "00_设定总表.md"), "utf8");
    expect(overview).not.toContain("<!-- avw:auto:start name=设定总表 -->");
    expect(overview).not.toContain("<!-- avw:auto:end name=设定总表 -->");
    for (const heading of ["## 角色", "## 场景", "## 道具", "## 风格"]) {
      expect(overview).toContain(heading);
    }
    expect(overview).toContain("| 对象名 | 稳定 ID | 子变体（状态/角度） | 参考标记 | 参考图数 | 打开 |");

    const characters = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "角色", "角色示例", "00_角色示例.md"), "utf8");
    const scenes = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "场景", "场景示例", "00_场景示例.md"), "utf8");
    const props = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "道具", "道具示例", "00_道具示例.md"), "utf8");
    const styles = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "风格", "风格示例", "00_风格示例.md"), "utf8");

    expect(characters).toMatch(/^#\s*角色示例\s*$/mu);
    expect(characters).toContain("- ID：chr-");
    expect(characters).toMatch(/^##\s*状态：/mu);
    expect(characters).toContain("@角色示例三视图");
    expect(characters).not.toMatch(/^##\s*角色细节\s*$/mu);

    expect(scenes).toMatch(/^#\s*场景示例\s*$/mu);
    expect(scenes).toContain("- ID：scn-");
    expect(scenes).toMatch(/^##\s*角度：/mu);
    expect(scenes).toContain("@场景示例场景图");
    expect(scenes).not.toMatch(/^##\s*场景细节\s*$/mu);

    expect(props).toMatch(/^#\s*道具示例\s*$/mu);
    expect(props).toContain("- ID：prop-");
    expect(props).toContain("@道具示例道具图");

    expect(styles).toMatch(/^#\s*风格示例\s*$/mu);
    expect(styles).toContain("- ID：sty-");
    expect(styles).toContain("@风格示例风格图");

    for (const flatLegacy of ["角色设定.md", "场景设定.md", "道具清单.md"]) {
      expect(await fs.pathExists(path.join(packTemplatesRoot, "02_世界设定", flatLegacy))).toBe(false);
    }
  });

  test("Step 3 D64 templates replace legacy 03_分镜脚本/分镜卡.md with 03_分镜与镜头/", async () => {
    expect(await fs.pathExists(path.join(packTemplatesRoot, "03_分镜脚本", "分镜卡.md"))).toBe(false);
    const storyboard = await fs.readFile(
      path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN.md"),
      "utf8"
    );
    expect(storyboard).toMatch(/^####\s*关键帧 01\s*$/mu);
    expect(storyboard).not.toMatch(/^-\s*分镜 \d+[：:]/mu);
  });

  test("unfilled Step 2 templates produce no missing-asset false positives", async () => {
    const characters = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "角色", "角色示例", "00_角色示例.md"), "utf8");
    const scenes = await fs.readFile(path.join(packTemplatesRoot, "02_世界设定", "场景", "场景示例", "00_场景示例.md"), "utf8");
    expect(findMissingCharacterTriViews(characters)).toEqual([]);
    expect(findMissingSceneReferenceImages(scenes)).toEqual([]);
  });

  test("content tree templates exist at the spec paths", async () => {
    const expected = [
      path.join("03_分镜与镜头", "00_镜头总表.md"),
      path.join("03_分镜与镜头", "01_分镜总表.md"),
      path.join("03_分镜与镜头", "场-XXX", "00_场总览.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "00_镜头组总览.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "00_镜头-NNN.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN-无关键帧示例.md")
    ];
    for (const relPath of expected) {
      expect(await fs.pathExists(path.join(packTemplatesRoot, relPath))).toBe(true);
    }
  });

  test("content tree templates stay placeholder-only and use relative paths", async () => {
    const expected = [
      path.join("03_分镜与镜头", "00_镜头总表.md"),
      path.join("03_分镜与镜头", "01_分镜总表.md"),
      path.join("03_分镜与镜头", "场-XXX", "00_场总览.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "00_镜头组总览.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "00_镜头-NNN.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN.md"),
      path.join("03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN-无关键帧示例.md")
    ];
    for (const relPath of expected) {
      const template = await fs.readFile(path.join(packTemplatesRoot, relPath), "utf8");
      // 每份都要有文件用途说明与占位符骨架，避免被填成某个具体项目的内容。
      expect(template).toContain("## 文件用途");
      expect(template).toMatch(/<[^>\n]+>/u);
      // 只允许相对路径：不得出现盘符、file:// 或 vscode://。
      expect(template).not.toMatch(/[A-Za-z]:[\\/]|file:\/\/|vscode:\/\//u);
    }
  });

  test("content tree overview templates declare their auto blocks", async () => {
    const shotOverview = await fs.readFile(path.join(packTemplatesRoot, "03_分镜与镜头", "00_镜头总表.md"), "utf8");
    const storyboardOverview = await fs.readFile(path.join(packTemplatesRoot, "03_分镜与镜头", "01_分镜总表.md"), "utf8");
    const sceneOverview = await fs.readFile(path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "00_场总览.md"), "utf8");
    const groupOverview = await fs.readFile(
      path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "00_镜头组总览.md"),
      "utf8"
    );

    expect(shotOverview).toContain("<!-- avw:auto:start name=镜头总表 -->");
    expect(shotOverview).toContain("<!-- avw:auto:end name=镜头总表 -->");
    expect(storyboardOverview).toContain("<!-- avw:auto:start name=分镜总表 -->");
    expect(storyboardOverview).toContain("<!-- avw:auto:end name=分镜总表 -->");
    expect(sceneOverview).toContain("<!-- avw:auto:start name=场镜头组表 -->");
    expect(sceneOverview).toContain("<!-- avw:auto:end name=场镜头组表 -->");
    expect(groupOverview).toContain("<!-- avw:auto:start name=组镜头表 -->");
    expect(groupOverview).toContain("<!-- avw:auto:end name=组镜头表 -->");
  });

  test("shot summary template declares the D64 content tree blocks", async () => {
    const shotSummary = await fs.readFile(
      path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "00_镜头-NNN.md"),
      "utf8"
    );
    for (const name of ["分镜速览", "图片提示词", "镜头段拼装", "完整视频提示词预览"]) {
      expect(shotSummary).toContain(`<!-- avw:auto:start name=${name} -->`);
      expect(shotSummary).toContain(`<!-- avw:auto:end name=${name} -->`);
    }
    for (const name of ["视频提示词前段", "整镜介绍", "视频提示词后段", "自定义负面约束"]) {
      expect(shotSummary).toContain(`<!-- avw:manual:start name=${name} -->`);
      expect(shotSummary).toContain(`<!-- avw:manual:end name=${name} -->`);
    }
  });

  test("storyboard template keeps the three required parts and a prompt code fence", async () => {
    const storyboardDir = path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN");
    for (const fileName of ["分镜-NN.md", "分镜-NN-无关键帧示例.md"]) {
      const storyboard = await fs.readFile(path.join(storyboardDir, fileName), "utf8");
      // 解析器按小节标题识别三部分：含「本段正文」的小节、含「关键帧」的小节、含「视频提示词」的小节。
      expect(storyboard).toMatch(/^#{2,3}\s+[^\n]*本段正文[^\n]*$/mu);
      expect(storyboard).toMatch(/^#{2,3}\s+[^\n]*关键帧[^\n]*$/mu);
      expect(storyboard).toMatch(/^#{2,3}\s+[^\n]*视频提示词[^\n]*$/mu);
      // 视频提示词片段必须写在代码块里，否则整镜拼装拿不到正文。
      expect(storyboard).toContain("```text");
      expect(storyboard).toContain("整段视频提交请用");
      expect(storyboard).toContain("镜头汇总");
    }
  });

  test("storyboard template keeps keyframe headings at level four", async () => {
    const storyboard = await fs.readFile(
      path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN.md"),
      "utf8"
    );
    // 解析器只在 ##/### 处切小节：关键帧标题若写成 ### 级，会被当成新小节，导致本段关键帧解析为空。
    expect(storyboard).toMatch(/^####\s*关键帧 01\s*$/mu);
    expect(storyboard).not.toMatch(/^###\s*关键帧 \d+\s*$/mu);
    expect(storyboard).toContain("对应分镜：");
    expect(storyboard).toContain("关键时刻：");
  });

  test("content tree templates parse cleanly with the content tree reader", async () => {
    const storyboardDir = path.join(packTemplatesRoot, "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN");
    const shotDirRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001";

    const withKeyframes = await fs.readFile(path.join(storyboardDir, "分镜-NN.md"), "utf8");
    const withKeyframeDoc = parseStoryboardDocument(path.posix.join(shotDirRel, "分镜-01.md"), withKeyframes);
    expect(withKeyframeDoc.issues).toEqual([]);
    expect(withKeyframeDoc.keyframes).toHaveLength(1);
    expect(withKeyframeDoc.videoPromptSegment).toBeTruthy();

    const withoutKeyframes = await fs.readFile(path.join(storyboardDir, "分镜-NN-无关键帧示例.md"), "utf8");
    const withoutKeyframeDoc = parseStoryboardDocument(path.posix.join(shotDirRel, "分镜-02.md"), withoutKeyframes);
    expect(withoutKeyframeDoc.issues).toEqual([]);
    expect(withoutKeyframeDoc.keyframes).toHaveLength(0);
    expect(withoutKeyframeDoc.videoPromptSegment).toBeTruthy();

    const shotSummary = await fs.readFile(path.join(storyboardDir, "00_镜头-NNN.md"), "utf8");
    const shotDoc = parseShotDocument(path.posix.join(shotDirRel, "00_镜头-001.md"), shotSummary);
    expect(shotDoc.issues).toEqual([]);
    for (const body of [
      shotDoc.segmentDigest,
      shotDoc.imagePrompt,
      shotDoc.segmentsBody,
      shotDoc.promptBefore,
      shotDoc.promptAfter,
      shotDoc.videoPromptPreview
    ]) {
      expect(body).toBeTruthy();
    }
  });

  test("work record templates exist at the spec paths with the confirmation contract", async () => {
    const workRecordRoot = path.join(packTemplatesRoot, "工作记录");
    const guidePath = path.join(workRecordRoot, "00_工作记录说明.md");
    const proposalPath = path.join(workRecordRoot, "修改提案", "00_修改提案模板.md");
    const handoverPath = path.join(workRecordRoot, "交接", "00_交接模板.md");
    for (const filePath of [guidePath, proposalPath, handoverPath]) {
      expect(await fs.pathExists(filePath)).toBe(true);
    }

    const proposal = await fs.readFile(proposalPath, "utf8");
    expect(proposal).toContain("未确认不得写入");
    expect(proposal).toContain("基线哈希");
    const proposalHeadings = [
      "## 1. 本次目标",
      "## 2. 原文与基线",
      "## 3. 逐文件改法",
      "## 4. 保留项与影响范围",
      "## 5. 确认范围",
      "## 6. 实际写入结果"
    ];
    for (const heading of proposalHeadings) {
      expect(proposal).toContain(heading + "\n");
    }
    expect(proposal.match(/^## \d+\./gmu)).toHaveLength(proposalHeadings.length);

    const handover = await fs.readFile(handoverPath, "utf8");
    const handoverHeadings = ["## 1. 本次目标", "## 2. 已确认结论", "## 3. 提案位置", "## 4. 实际改动", "## 5. 下一动作"];
    for (const heading of handoverHeadings) {
      expect(handover).toContain(heading + "\n");
    }
    expect(handover.match(/^## \d+\./gmu)).toHaveLength(handoverHeadings.length);
  });

  test("work record templates use relative paths only", async () => {
    for (const relPath of [
      path.join("工作记录", "00_工作记录说明.md"),
      path.join("工作记录", "修改提案", "00_修改提案模板.md"),
      path.join("工作记录", "交接", "00_交接模板.md")
    ]) {
      const template = await fs.readFile(path.join(packTemplatesRoot, relPath), "utf8");
      // 只允许相对路径：不得出现盘符、file:// 或 vscode://。
      expect(template).not.toMatch(/[A-Za-z]:[\\/]|file:\/\/|vscode:\/\//u);
    }
  });

  test("a freshly initialized project with seeded templates passes full verification", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-template-compliance-"));
    tempRoots.push(root);
    await createProject({
      targetRoot: root,
      projectName: "compliance-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "research"
    });
    const projectRoot = path.join(root, "compliance-project");

    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "00_设定总表.md"))).toBe(true);
    for (const categoryDir of ["角色", "场景", "道具", "风格"]) {
      expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", categoryDir))).toBe(true);
    }
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "角色设定.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "场景设定.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "道具清单.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "04_图片提示词"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频提示词"))).toBe(false);
    // 工作记录三份模板播种后不应影响完整校验。
    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "00_工作记录说明.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "修改提案", "00_修改提案模板.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "交接", "00_交接模板.md"))).toBe(true);

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result).toEqual({ ok: true, issues: [] });
  });

  test("a freshly initialized gpt-image-2 project passes full verification", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-template-compliance-gpt-"));
    tempRoots.push(root);
    await createProject({
      targetRoot: root,
      projectName: "compliance-gpt-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "gpt-image-2",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    const projectRoot = path.join(root, "compliance-gpt-project");

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result).toEqual({ ok: true, issues: [] });
  });

  test("a freshly initialized midjourney project passes full verification", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-template-compliance-mj-"));
    tempRoots.push(root);
    await createProject({
      targetRoot: root,
      projectName: "compliance-mj-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "midjourney",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    const projectRoot = path.join(root, "compliance-mj-project");

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result).toEqual({ ok: true, issues: [] });
  });

  test("a freshly initialized dreamina project passes full verification", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-template-compliance-dreamina-"));
    tempRoots.push(root);
    await createProject({
      targetRoot: root,
      projectName: "compliance-dreamina-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "dreamina",
      videoPlatform: "dreamina",
      startFrom: "script"
    });
    const projectRoot = path.join(root, "compliance-dreamina-project");

    const result = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(result).toEqual({ ok: true, issues: [] });
  });
});
