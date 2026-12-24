import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  sharedAgentDocMarkers,
  sharedAgentEntryContent,
  sharedAiWorkspaceDocs
} from "../src/lib/agent-workspace.js";
import { assembleContentTree } from "../src/lib/content-assemble.js";
import { checkProjectFreshness, diagnoseProject, renderFreshnessReport } from "../src/lib/doctor.js";
import { verifyLibtvProject } from "../src/lib/libtv/verify.js";
import { SUPPORTED_PROMPT_LINT_RULES } from "../src/lib/constants.js";
import {
  extractBoundReferenceAssets,
  lintProjectPrompts,
  PROMPT_LINT_RULE_SET,
  PROMPT_LINT_SUGGESTIONS
} from "../src/lib/prompt-linter.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];

async function makeTempProject(prefix = "avw-mod4-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.remove(dir);
  }
});

async function writeMinimalProjectScaffold(
  root: string,
  options: {
    imagePlatform?: string;
    videoPlatform?: string;
    videoModel?: string;
    maxShotSeconds?: number;
    keyframeMode?: "all" | "on_demand" | "skip";
    profile?: "standard" | "agile";
    singleFileShot?: boolean;
    researchEnabled?: boolean;
    contentTree?: boolean;
    agentLayout?: "legacy6" | "new2";
    lintConfigYaml?: string;
  } = {}
): Promise<void> {
  const imagePlatform = options.imagePlatform ?? "midjourney";
  const videoPlatform = options.videoPlatform ?? "seedance";
  const lines: string[] = [
    "pack: official-ai-video",
    "ide: codex",
    'aspect_ratio: "21:9"',
    "platforms:",
    "  image:",
    `    default: ${imagePlatform}`,
    "  video:",
    `    default: ${videoPlatform}`,
    ...(options.videoModel ? [`    model: ${options.videoModel}`] : []),
    ...(options.maxShotSeconds !== undefined ? [`    max_shot_seconds: ${options.maxShotSeconds}`] : []),
    "workflow:",
    `  research_step:`,
    `    enabled: ${options.researchEnabled ?? false}`,
    "  enhanced_flow:",
    "    enabled: true",
    ...(options.keyframeMode ? [`  keyframe_mode: ${options.keyframeMode}`] : []),
    ...(options.profile ? [`  profile: ${options.profile}`] : []),
    ...(options.singleFileShot ? ["  single_file_shot: true"] : []),
    ...(options.contentTree ? ["content:", "  format_version: 1"] : [])
  ];
  if (options.lintConfigYaml) {
    lines.push(options.lintConfigYaml);
  }
  await fs.writeFile(path.join(root, "project.config.yaml"), lines.join("\n") + "\n", "utf8");

  // Codex IDE runtime
  await fs.ensureDir(path.join(root, ".codex/cranefilm"));
  await fs.ensureDir(path.join(root, ".codex/skills/film-workflow"));
  await fs.writeFile(path.join(root, ".codex/cranefilm/WORKFLOW_OVERVIEW.md"), "# overview\n", "utf8");
  await fs.writeFile(path.join(root, ".codex/skills/film-workflow/SKILL.md"), "# skill\n", "utf8");
  await fs.writeFile(
    path.join(root, ".codex/agent-rules.md"),
    "AGENTS.md 文档/智能体工作区 project-step-files\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(root, ".codex/repo-context.md"),
    "AGENTS.md 文档/智能体工作区 project-step-files\n",
    "utf8"
  );

  // Shared agent workspace
  await fs.writeFile(path.join(root, "AGENTS.md"), sharedAgentEntryContent(), "utf8");
  const docsDir = path.join(root, "文档/智能体工作区");
  await fs.ensureDir(docsDir);
  if (options.agentLayout === "new2") {
    const markerLine = sharedAgentDocMarkers.join("；");
    await fs.writeFile(path.join(docsDir, "入口说明.md"), `# 入口说明\n\n${markerLine}\n`, "utf8");
    await fs.writeFile(path.join(docsDir, "边界与交接.md"), `# 边界与交接\n\n${markerLine}\n`, "utf8");
  } else {
    for (const [name, content] of Object.entries(sharedAiWorkspaceDocs)) {
      await fs.writeFile(path.join(docsDir, name), content, "utf8");
    }
  }

  // Step 6 required files
  await fs.ensureDir(path.join(root, "06_执行计划"));
  await fs.writeFile(path.join(root, "06_执行计划/00_执行计划.md"), "# 执行计划\n", "utf8");
  await fs.writeFile(path.join(root, "06_执行计划/01_图片执行计划.md"), "# 图片执行计划\n", "utf8");
  await fs.writeFile(path.join(root, "06_执行计划/02_视频执行计划.md"), "# 视频执行计划\n", "utf8");
}

function validStep5FileContent(options: {
  shotNum?: string;
  durationSec?: number;
  copyPrompt?: string;
  negatives?: string[];
  canvasCard?: string;
  assets?: string[];
  keyframes?: string;
} = {}): string {
  const shotNum = options.shotNum ?? "001";
  const durationSec = options.durationSec ?? 15;
  const copyPrompt =
    options.copyPrompt ??
    "镜头1：冬日清冷天光下的空净木桌近景，老陈坐在靠大窗户一侧端起白瓷茶杯，动作克制自然；无配乐、无字幕。";
  const negatives = options.negatives ?? [
    `- 不得超过 ${durationSec}秒。`,
    "- 不得超过 6 个连续编号的镜头段。",
    "- 排除：画面中不得出现现代塑料瓶。"
  ];
  const assets = options.assets ?? ["@老陈三视图"];
  const keyframes = options.keyframes ?? "无独立关键帧";

  return [
    `# 镜头-${shotNum}：测试镜头`,
    "",
    "## 元信息",
    "",
    "- 镜头组：镜头组-001",
    `- 镜头编号：镜头-${shotNum}`,
    `- 目标时长：${durationSec}秒`,
    "- 分镜数量：1（1—6 段）",
    `- 关键帧文件：${keyframes}`,
    "",
    "## 可复制提示词",
    "",
    "```text",
    copyPrompt,
    "```",
    "",
    "## 负面约束",
    "",
    ...negatives,
    "",
    "## 平台执行设置",
    "",
    "| 项目 | 值 |",
    "| --- | --- |",
    "| 默认视频平台 | Seedance（seedance） |",
    "| 执行模型 | Seedance 2.5 |",
    "| 参考模式 | 全能参考模式 |",
    "| 输入方式 | 多图参考直驱 + 文字提示词（无独立关键帧） |",
    `| 目标时长 | ${durationSec}秒 |`,
    "| 画幅 | 21:9 |",
    `| 参考素材 | ${assets.join("、")} |`,
    "| 素材上传顺序 | 老陈三视图 |",
    "| 负面约束 | 见上方「负面约束」区块 |",
    "",
    "## 参考素材映射",
    "",
    "- @老陈三视图：待补",
    ...(options.canvasCard ? ["", "## 画布执行卡", "", options.canvasCard] : [])
  ].join("\n");
}

describe("verify gate refactor", () => {
  it("supports keyframe_mode skip and on_demand gating without Midjourney false positives", async () => {
    const skipRoot = await makeTempProject("avw-skip-");
    await writeMinimalProjectScaffold(skipRoot, {
      imagePlatform: "midjourney",
      keyframeMode: "skip",
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(skipRoot, "03_分镜与镜头/镜头组-001"));
    await fs.writeFile(path.join(skipRoot, "03_分镜与镜头/镜头组-001/00_镜头组说明.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(skipRoot, "03_分镜与镜头/镜头组-001/镜头-001.md"),
      "# 镜头-001\n\n### 分镜 1\n\n固定镜头。\n",
      "utf8"
    );
    await fs.ensureDir(path.join(skipRoot, "05_视频生成/镜头组-001"));
    await fs.writeFile(
      path.join(skipRoot, "05_视频生成/镜头组-001/镜头-001.md"),
      validStep5FileContent(),
      "utf8"
    );

    // skip 模式下无 Step 4 文件时正常通过（0 帧下限为 0）
    const skipResult = await verifyProject({ projectRoot: skipRoot, ide: "codex", pack: "official-ai-video" });
    expect(skipResult.ok).toBe(true);
    expect(skipResult.issues).toEqual([]);

    // skip 模式下若存在畸形 Step 4 补帧文件，照常执行 Step 4 小节与映射校验（D63）
    await fs.ensureDir(path.join(skipRoot, "04_关键帧生成/镜头组-001"));
    await fs.writeFile(
      path.join(skipRoot, "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md"),
      "# 坏占位\n（尚未写）\n",
      "utf8"
    );
    const skipBadStep4 = await verifyProject({ projectRoot: skipRoot, ide: "codex", pack: "official-ai-video" });
    expect(skipBadStep4.ok).toBe(false);
    expect(skipBadStep4.issues.some((i) => i.code === "missing-step4-section")).toBe(true);
    expect(skipBadStep4.issues.some((i) => i.code === "invalid-keyframe-mapping")).toBe(true);

    // skip 模式下 0 帧镜头仍必须执行 Step 5 契约检查（镜头N 与分镜数一致）
    await fs.remove(path.join(skipRoot, "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md"));
    await fs.writeFile(
      path.join(skipRoot, "03_分镜与镜头/镜头组-001/镜头-001.md"),
      "# 镜头-001\n\n### 分镜 1\n\n固定镜头。\n\n### 分镜 2\n\n抬眼。\n",
      "utf8"
    );
    const skipBadStep5 = await verifyProject({ projectRoot: skipRoot, ide: "codex", pack: "official-ai-video" });
    expect(skipBadStep5.ok).toBe(false);
    expect(skipBadStep5.issues.some((i) => i.code === "invalid-step5-contract")).toBe(true);

    // P1 回归：旧非内容树 skip 项目中，一镜补帧（hasStep4Files=true）时，另一 0 帧镜头不误报 missing-step3-step4-link。
    await fs.writeFile(
      path.join(skipRoot, "03_分镜与镜头/镜头组-001/镜头-001.md"),
      "# 镜头-001\n\n### 分镜 1\n\n固定镜头。\n\n[关键帧](../../04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md)\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(skipRoot, "03_分镜与镜头/镜头组-001/镜头-002.md"),
      "# 镜头-002\n\n### 分镜 1\n\n0 帧直出镜头。\n",
      "utf8"
    );
    await fs.ensureDir(path.join(skipRoot, "04_关键帧生成/镜头组-001"));
    await fs.writeFile(
      path.join(skipRoot, "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md"),
      [
        "# 镜头-001 关键帧 01：图片提示词",
        "",
        "## 快速导读",
        "",
        "- 画面内容：静物。",
        "",
        "## 维护元信息",
        "",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 1",
        "- 关键时刻：起幅",
        "",
        "## 中文完整版本",
        "",
        "桌面静物。",
        "",
        "## 可复制提示词",
        "",
        "桌面静物。",
        "避免：现代塑料。"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(skipRoot, "05_视频生成/镜头组-001/镜头-002.md"),
      validStep5FileContent(),
      "utf8"
    );
    const mixedSkip = await verifyProject({ projectRoot: skipRoot, ide: "codex", pack: "official-ai-video" });
    expect(mixedSkip.issues.filter((i) => i.code === "missing-step3-step4-link")).toEqual([]);

    // on_demand: placeholder Step 4 exempts MJ strict checks, but still checks forbidden text
    const onDemandRoot = await makeTempProject("avw-ondemand-");
    await writeMinimalProjectScaffold(onDemandRoot, {
      imagePlatform: "midjourney",
      keyframeMode: "on_demand",
      agentLayout: "legacy6"
    });
    await fs.ensureDir(path.join(onDemandRoot, "03_分镜与镜头/镜头组-001"));
    await fs.writeFile(path.join(onDemandRoot, "03_分镜与镜头/镜头组-001/00_镜头组说明.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(onDemandRoot, "03_分镜与镜头/镜头组-001/镜头-001.md"),
      "# 镜头-001\n\n### 分镜 1\n\n绑定 @老陈三视图。\n\n[关键帧](../../04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md)\n",
      "utf8"
    );
    await fs.ensureDir(path.join(onDemandRoot, "02_世界设定/角色/老陈"));
    await fs.writeFile(
      path.join(onDemandRoot, "02_世界设定/角色/老陈/00_老陈.md"),
      "# 老陈\n\n- 主角色：是\n- 三视图引用：@老陈三视图\n",
      "utf8"
    );
    await fs.ensureDir(path.join(onDemandRoot, "04_关键帧生成/镜头组-001"));
    await fs.writeFile(
      path.join(onDemandRoot, "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md"),
      [
        "# 镜头-001 关键帧 01：图片提示词",
        "",
        "## 快速导读",
        "",
        "- 画面锚点：画布对话直接生成。",
        "",
        "## 维护元信息",
        "",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 1",
        "- 关键时刻：门口站立",
        "",
        "## 中文完整版本",
        "",
        "```text",
        "（本段关键帧提示词尚未写，朝北看去，承接001，没有任何还在停靠的汽车）",
        "```",
        "",
        "## 可复制提示词",
        "",
        "```text",
        "（本段关键帧可复制提示词尚未写）",
        "```",
        "",
        "## 负面约束",
        "",
        "- 避免：塑料质感。"
      ].join("\n"),
      "utf8"
    );
    await fs.ensureDir(path.join(onDemandRoot, "05_视频生成/镜头组-001"));
    await fs.writeFile(
      path.join(onDemandRoot, "05_视频生成/镜头组-001/镜头-001.md"),
      validStep5FileContent({ keyframes: "[关键帧 01](../../04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md)" }),
      "utf8"
    );

    const onDemandPass = await verifyProject({ projectRoot: onDemandRoot, ide: "codex", pack: "official-ai-video" });
    expect(onDemandPass.issues).toEqual([]);
    expect(onDemandPass.ok).toBe(true);
    expect(onDemandPass.warnings?.some((w) => w.path?.includes("04_关键帧生成")) ?? false).toBe(false);

    // In on_demand mode, forbidden words like 参考前文 are STILL caught
    await fs.appendFile(
      path.join(onDemandRoot, "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md"),
      "\n参考前文。\n",
      "utf8"
    );
    const onDemandForbidden = await verifyProject({ projectRoot: onDemandRoot, ide: "codex", pack: "official-ai-video" });
    expect(onDemandForbidden.ok).toBe(false);
    expect(onDemandForbidden.issues.some((i) => i.code === "step4-forbidden-text")).toBe(true);

    // Real filled Step 4 file under midjourney + on_demand STILL triggers MJ strict check
    await fs.writeFile(
      path.join(onDemandRoot, "04_关键帧生成/镜头组-001/镜头-001-关键帧-01.md"),
      [
        "# 镜头-001 关键帧 01：图片提示词",
        "",
        "## 快速导读",
        "",
        "- 画面内容：冬日门前全景",
        "",
        "## 维护元信息",
        "",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 1",
        "- 关键时刻：门口站立",
        "",
        "## 中文完整版本",
        "",
        "```text",
        "简短中文提示词",
        "```",
        "",
        "## 可复制提示词",
        "",
        "```text",
        "A man standing in snow",
        "```",
        "",
        "## 负面约束",
        "",
        "- 避免：塑料质感。",
        "",
        "## 平台执行参数",
        "",
        "- 平台：midjourney",
        "- 版本：--v 8.2 --ar 21:9 --style raw"
      ].join("\n"),
      "utf8"
    );
    const onDemandRealMj = await verifyProject({ projectRoot: onDemandRoot, ide: "codex", pack: "official-ai-video" });
    expect(onDemandRealMj.ok).toBe(false);
    expect(onDemandRealMj.issues.some((i) => i.code === "invalid-step4-midjourney-chinese-length")).toBe(true);
  });

  it("scopes {{Mixed N}} check away from 画布执行卡, validates configurable duration and 14秒 generic negative", async () => {
    const root = await makeTempProject("avw-step5-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      maxShotSeconds: 15,
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "03_分镜与镜头/镜头组-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/镜头组-001/00_镜头组说明.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/镜头组-001/镜头-001.md"),
      "# 镜头-001\n\n### 分镜 1\n\n固定镜头。\n",
      "utf8"
    );
    await fs.ensureDir(path.join(root, "05_视频生成/镜头组-001"));

    // 1) 画布执行卡 containing {{Mixed 1}} must pass; 14秒 generic-only must trigger step5-generic-negative-only
    await fs.writeFile(
      path.join(root, "05_视频生成/镜头组-001/镜头-001.md"),
      validStep5FileContent({
        durationSec: 14,
        negatives: ["- 不得超过 14秒。", "- 不得超过 6 个连续编号的镜头段。"],
        canvasCard: "| 1 | `{{Mixed 1}}` | @老陈三视图 | 角色图 |"
      }),
      "utf8"
    );
    const res1 = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(res1.issues.some((i) => i.code === "invalid-step5-contract")).toBe(false);
    expect(res1.issues.some((i) => i.code === "step5-generic-negative-only")).toBe(true);

    // 2) {{Mixed 1}} inside 可复制提示词 + duration 20 > 15 triggers both errors
    await fs.writeFile(
      path.join(root, "05_视频生成/镜头组-001/镜头-001.md"),
      validStep5FileContent({
        durationSec: 20,
        copyPrompt: "镜头1：参考 {{Mixed 1}} 站立；无配乐、无字幕。",
        canvasCard: "| 1 | `{{Mixed 1}}` | @老陈三视图 | 角色图 |"
      }),
      "utf8"
    );
    const res2 = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(res2.issues.some((i) => i.code === "invalid-step5-contract")).toBe(true);
    expect(res2.issues.some((i) => i.code === "shot-duration-exceeded")).toBe(true);
  });

  it("fixes absolute-path-link false positives on https://, http://, mailto:, and inline code while blocking real absolute paths", async () => {
    const root = await makeTempProject("avw-links-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      profile: "agile",
      researchEnabled: true,
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "00_前期研究"));
    await fs.writeFile(
      path.join(root, "00_前期研究/01_资料索引.md"),
      [
        "# 资料索引",
        "",
        "| ID | 链接 |",
        "| --- | --- |",
        "| SRC-0001 | [B站](https://www.bilibili.com/video/BV1X1T5zYELp/) |",
        "| SRC-0002 | [央视](http://m.news.cctv.com/2017/06/17/test.shtml) |",
        "| SRC-0003 | [邮件](mailto:contact@example.com) |",
        `| SRC-0004 | 示例行内代码：\`${["C:", "Users", "demo", "file.md"].join("\\")}\` |`
      ].join("\n"),
      "utf8"
    );
    const okRes = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(okRes.issues.some((i) => i.code === "absolute-path-link")).toBe(false);

    // Real drive path outside inline code must still be caught
    await fs.writeFile(
      path.join(root, "00_前期研究/01_资料索引.md"),
      "# 资料索引\n\n[本地](D:/secret/local.md)\n",
      "utf8"
    );
    const badRes = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(badRes.issues.some((i) => i.code === "absolute-path-link")).toBe(true);
  });

  it("filters @ reference assets at clause level and ignores ## 六、共同要求", async () => {
    const sample = [
      "## 三、完整视频提示词",
      "排除白天窗光，以 @老陈三视图 固定人物，不绑定 @烧纸灰堆道具图，再绑定 @老陈家院落场景图。",
      "",
      "## 六、共同要求",
      "- 本镜严禁绑定 @未声明违禁道具图，也不要出现 @另一个测试道具图。"
    ].join("\n");
    const tokens = extractBoundReferenceAssets(sample, { excludeSections: true }).map((t) => t.token);
    expect(tokens).toEqual(["@老陈三视图", "@老陈家院落场景图"]);

    const root = await makeTempProject("avw-clause-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "02_世界设定/角色/老陈"));
    await fs.writeFile(
      path.join(root, "02_世界设定/角色/老陈/00_老陈.md"),
      "# 老陈\n\n- 主角色：是\n- 三视图引用：@老陈三视图\n",
      "utf8"
    );
    await fs.ensureDir(path.join(root, "03_分镜与镜头/镜头组-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/镜头组-001/00_镜头组说明.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/镜头组-001/镜头-001.md"),
      [
        "# 镜头-001",
        "",
        "### 分镜 1",
        "",
        "绑定 @老陈三视图 与 @镜头006尾帧衔接帧。",
        "",
        "## 六、共同要求",
        "- 不绑定 @烧纸灰堆道具图。"
      ].join("\n"),
      "utf8"
    );
    await fs.ensureDir(path.join(root, "05_视频生成/_衔接帧"));
    await fs.writeFile(path.join(root, "05_视频生成/_衔接帧/镜头006尾帧_衔接帧_v001_c01.png"), "png", "utf8");
    const res = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(res.issues.some((i) => i.code === "undeclared-reference-asset")).toBe(false);
  });

  it("handles workflow.single_file_shot cleanly without content-summary-stale on omitted auto block", async () => {
    const root = await makeTempProject("avw-single-shot-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      contentTree: true,
      singleFileShot: true,
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/00_镜头总表.md"), "# 镜头总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/01_分镜总表.md"), "# 分镜总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
      "# 镜头-001\n\n- 观看顺序：1\n- 目标时长：15 秒\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段正文",
        "",
        "- **画面与动作**：老陈站在门前。",
        "",
        "## 二、关键帧",
        "",
        "无。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：老陈站在门前；无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await fs.ensureDir(path.join(root, "05_视频生成"));
    await fs.writeFile(
      path.join(root, "05_视频生成/00_视频发片提示词总单.md"),
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        validStep5FileContent({ copyPrompt: "镜头1：老陈站在门前；无配乐、无字幕。" }),
        "<!-- avw:dispatch:end -->"
      ].join("\n"),
      "utf8"
    );

    const res = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(res.issues.some((i) => i.code === "content-summary-stale")).toBe(false);
    expect(res.ok).toBe(true);
  });

  it("accepts [a-z]? shot suffixes such as 镜头-007a in Step 4 and supports lint whitelists and disable switch", async () => {
    const root = await makeTempProject("avw-suffix-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "nanobanana",
      keyframeMode: "on_demand",
      agentLayout: "new2",
      lintConfigYaml: [
        "lint:",
        "  compass_whitelist:",
        '    - "朝南"',
        "  dialect_whitelist:",
        '    - "大舌头"'
      ].join("\n")
    });
    await fs.ensureDir(path.join(root, "02_世界设定/角色/老陈"));
    await fs.writeFile(
      path.join(root, "02_世界设定/角色/老陈/00_老陈.md"),
      "# 老陈\n\n- 主角色：是\n- 三视图引用：@老陈三视图\n- 说话方式：东北口音、大舌头。\n",
      "utf8"
    );
    await fs.ensureDir(path.join(root, "03_分镜与镜头/镜头组-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/镜头组-001/00_镜头组说明.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/镜头组-001/镜头-007a.md"),
      "# 镜头-007a\n\n### 分镜 1\n\n[关键帧](../../04_关键帧生成/镜头组-001/镜头-007a-关键帧-01.md)\n",
      "utf8"
    );
    await fs.ensureDir(path.join(root, "04_关键帧生成/镜头组-001"));
    await fs.writeFile(
      path.join(root, "04_关键帧生成/镜头组-001/镜头-007a-关键帧-01.md"),
      [
        "# 镜头-007a 关键帧 01",
        "",
        "## 快速导读",
        "",
        "- 画面锚点：按需",
        "",
        "## 维护元信息",
        "",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-007a",
        "- 对应分镜：分镜 1",
        "- 关键时刻：推门进屋"
      ].join("\n"),
      "utf8"
    );
    await fs.ensureDir(path.join(root, "05_视频生成/镜头组-001"));
    await fs.writeFile(
      path.join(root, "05_视频生成/镜头组-001/镜头-007a.md"),
      validStep5FileContent({
        shotNum: "007a",
        copyPrompt: "镜头1：朝南窗前，老陈带着东北口音说道：“天气真冷。”；无配乐、无字幕。",
        keyframes: "[关键帧 01](../../04_关键帧生成/镜头组-001/镜头-007a-关键帧-01.md)"
      }),
      "utf8"
    );

    const res = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(res.issues.some((i) => i.code === "invalid-keyframe-mapping")).toBe(false);
    expect(res.warnings?.some((w) => w.code === "prompt-compass-word") ?? false).toBe(false);
    expect(res.warnings?.some((w) => w.code === "dialect-reminder-check") ?? false).toBe(false);
  });
});

describe("Prompt Linter & Doctor Freshness", () => {
  it("detects all 7 prompt lint rules as warn by default and blocks when escalated to error", async () => {
    const root = await makeTempProject("avw-lint-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      contentTree: true,
      singleFileShot: true,
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "01_概念策划"));
    await fs.writeFile(
      path.join(root, "01_概念策划/剧本.md"),
      "# 剧本\n\n> “今天天气真冷啊，快进屋暖和暖和。”\n",
      "utf8"
    );
    await fs.ensureDir(path.join(root, "02_世界设定/角色/老陈"));
    await fs.writeFile(
      path.join(root, "02_世界设定/角色/老陈/00_老陈.md"),
      [
        "# 老陈",
        "",
        "- 主角色：是",
        "- 三视图引用：@老陈三视图",
        "- 说话方式：说话有极其浓重的东北口音，还伴随着一点大舌头。"
      ].join("\n"),
      "utf8"
    );
    for (const propName of ["c", "d", "e", "f", "g", "h"]) {
      await fs.ensureDir(path.join(root, `02_世界设定/道具/${propName}`));
      await fs.writeFile(
        path.join(root, `02_世界设定/道具/${propName}/00_${propName}.md`),
        [`# ${propName}`, "", "- 需要道具图：是", `- 道具图引用：@${propName}道具图`].join("\n"),
        "utf8"
      );
    }
    for (const sceneName of ["a", "b"]) {
      await fs.ensureDir(path.join(root, `02_世界设定/场景/${sceneName}`));
      await fs.writeFile(
        path.join(root, `02_世界设定/场景/${sceneName}/00_${sceneName}.md`),
        [`# ${sceneName}`, "", "- 需要场景图：是", `- 场景图引用：@${sceneName}场景图`].join("\n"),
        "utf8"
      );
    }
    await fs.ensureDir(path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/00_镜头总表.md"), "# 镜头总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/01_分镜总表.md"), "# 分镜总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    const sharedPrompt =
      "镜头1：@老陈三视图 坐在南席，朝北看去，参考图中承接001，路边没有任何还在停靠的汽车，老陈开口说道：“别走太急了。”；无配乐、无字幕。";
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
      [
        "# 镜头-001",
        "",
        "- 观看顺序：1",
        "- 目标时长：15 秒",
        "",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "参考 @老陈三视图、@a场景图、@b场景图、@c道具图、@d道具图、@e道具图、@f道具图、@g道具图、@h道具图。",
        "<!-- avw:manual:end name=视频提示词前段 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"),
      [
        "# 分镜-01",
        "",
        "## 一、本段正文",
        "",
        "- **人物与位置**：老陈坐在西席。",
        "",
        "## 二、关键帧",
        "",
        "无。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        sharedPrompt,
        "```"
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(root, { force: true, skipBackup: true });

    const warnResult = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(warnResult.issues).toEqual([]);
    expect(warnResult.ok).toBe(true);
    const warnCodes = new Set((warnResult.warnings ?? []).map((w) => w.code));
    expect(warnCodes.has("prompt-compass-word")).toBe(true);
    expect(warnCodes.has("prompt-meta-language")).toBe(true);
    expect(warnCodes.has("prompt-negative-in-positive")).toBe(true);
    expect(warnCodes.has("prompt-slot-overload")).toBe(true);
    expect(warnCodes.has("dialogue-coverage-check")).toBe(true);
    expect(warnCodes.has("prompt-body-drift")).toBe(true);
    expect(warnCodes.has("dialect-reminder-check")).toBe(true);

    // Step gating: --step 4 must not emit Step 5 lint warnings
    const step4WarnResult = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video", step: 4 });
    const step4WarnCodes = new Set((step4WarnResult.warnings ?? []).map((w) => w.code));
    expect(step4WarnCodes.has("prompt-slot-overload")).toBe(false);
    expect(step4WarnCodes.has("dialogue-coverage-check")).toBe(false);

    // Escalate one rule to error in project.config.yaml
    await fs.appendFile(
      path.join(root, "project.config.yaml"),
      "lint:\n  rules:\n    prompt-compass-word: error\n",
      "utf8"
    );
    const errorResult = await verifyProject({ projectRoot: root, ide: "codex", pack: "official-ai-video" });
    expect(errorResult.ok).toBe(false);
    expect(errorResult.issues.some((i) => i.code === "prompt-compass-word")).toBe(true);

    // Doctor advice covers new IssueCodes
    const doctorText = await diagnoseProject({
      issues: errorResult.issues,
      warnings: errorResult.warnings
    });
    expect(doctorText).toContain("Prompt Lint");
    expect(doctorText).toContain("Prompt Linter 提示");
  });

  it("verifies real 《南方见》 read-only sample patterns accurately", async () => {
    const sampleRoot = process.env.AVW_SEEYOU_SAMPLE_ROOT;
    if (!sampleRoot || !(await fs.pathExists(path.join(sampleRoot, "05_视频提示词")))) {
      return;
    }
    const lint = await lintProjectPrompts({ projectRoot: sampleRoot, config: null });
    const compassPaths = lint.warnings
      .filter((w) => w.code === "prompt-compass-word")
      .map((w) => w.path ?? "");

    // Must catch Scenes 1-5 compass words and emit 0 on Scene 6 (镜头-028..034)
    expect(compassPaths.some((p) => p.includes("场-001") && p.includes("镜头-001.md"))).toBe(true);
    expect(compassPaths.some((p) => p.includes("场-006"))).toBe(false);

    // Must catch 镜头-017 negative-in-positive ("已经没有任何还在停靠的汽车")
    const neg17 = lint.warnings.filter(
      (w) => w.code === "prompt-negative-in-positive" && (w.path ?? "").includes("镜头-017.md")
    );
    expect(neg17.length).toBeGreaterThan(0);

    // Must catch meta-language in 镜头-007 / 镜头-015 / 镜头-032
    const metaPaths = lint.warnings.filter((w) => w.code === "prompt-meta-language").map((w) => w.path ?? "");
    expect(metaPaths.some((p) => p.includes("镜头-007.md"))).toBe(true);
  });

  it("detects stale downstream documents in checkProjectFreshness and formats report", async () => {
    const root = await makeTempProject("avw-fresh-");
    await fs.ensureDir(path.join(root, "01_概念策划"));
    await fs.ensureDir(path.join(root, "02_世界设定/角色/老陈"));
    await fs.ensureDir(path.join(root, "00_前期研究"));
    await fs.ensureDir(path.join(root, "对外合作"));
    await fs.ensureDir(path.join(root, "_views/obsidian"));
    await fs.ensureDir(path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001"));

    const scriptPath = path.join(root, "01_概念策划/剧本.md");
    const rolePath = path.join(root, "02_世界设定/角色/老陈/00_老陈.md");
    const kernelPath = path.join(root, "01_概念策划/故事内核.md");
    const briefPath = path.join(root, "00_前期研究/04_创作简报.md");
    const coopPath = path.join(root, "对外合作/报价单.md");
    const shotPath = path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    const manifestPath = path.join(root, "_views/obsidian/投影清单.json");

    await fs.writeFile(scriptPath, "# 剧本\n新版剧本\n", "utf8");
    await fs.writeFile(rolePath, "# 老陈\n新版设定\n", "utf8");
    await fs.writeFile(kernelPath, "# 故事内核\n", "utf8");
    await fs.writeFile(briefPath, "# 创作简报\n", "utf8");
    await fs.writeFile(coopPath, "# 报价单\n", "utf8");
    await fs.writeFile(shotPath, "# 镜头-001\n\n来源：[老陈](../../../../02_世界设定/角色/老陈/00_老陈.md)\n", "utf8");
    await fs.writeJson(manifestPath, {
      files: [
        {
          vaultPath: "01/剧本.md",
          contentHash: "abc",
          sourcePath: "01_概念策划/剧本.md",
          sourceContentHash: "outdated-hash"
        }
      ]
    });

    const nowSec = Date.now() / 1000;
    const oldSec = nowSec - 300; // 5 minutes older than upstream
    await fs.utimes(kernelPath, oldSec, oldSec);
    await fs.utimes(briefPath, oldSec, oldSec);
    await fs.utimes(coopPath, oldSec, oldSec);
    await fs.utimes(shotPath, oldSec, oldSec);
    await fs.utimes(manifestPath, oldSec, oldSec);

    const report = await checkProjectFreshness(root);
    expect(report.ok).toBe(false);
    const staleTargets = new Set(report.staleItems.map((item) => item.downstreamPath));
    expect(staleTargets.has("01_概念策划/故事内核.md")).toBe(true);
    expect(staleTargets.has("00_前期研究/04_创作简报.md")).toBe(true);
    expect(staleTargets.has("对外合作/报价单.md")).toBe(true);
    expect(staleTargets.has("_views/obsidian/投影清单.json")).toBe(true);
    expect(staleTargets.has("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBe(true);

    const rendered = renderFreshnessReport(report);
    expect(rendered).toContain("全仓新鲜度巡检报告");
    expect(rendered).toContain("content assemble");
    expect(rendered).toContain("export-obsidian");
  });

  it("enforces 2s default freshness threshold, supports custom thresholdSeconds, never marks Step 1 stale from Step 2, and gives non-misleading shot remediation (M1 + M8)", async () => {
    const root = await makeTempProject("avw-fresh-m1-m8-");
    await fs.ensureDir(path.join(root, "01_概念策划"));
    await fs.ensureDir(path.join(root, "02_世界设定/道具/信物"));
    await fs.ensureDir(path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001"));

    const scriptPath = path.join(root, "01_概念策划/剧本.md");
    const kernelPath = path.join(root, "01_概念策划/故事内核.md");
    const decisionPath = path.join(root, "01_概念策划/00_决策记录.md");
    const propPath = path.join(root, "02_世界设定/道具/信物/00_信物.md");
    const shotPath = path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");

    await fs.writeFile(scriptPath, "# 剧本\n", "utf8");
    await fs.writeFile(kernelPath, "# 故事内核\n", "utf8");
    await fs.writeFile(decisionPath, "# 决策记录\n", "utf8");
    await fs.writeFile(propPath, "# 信物\n", "utf8");
    await fs.writeFile(shotPath, "# 镜头-001\n\n来源：[信物](../../../../02_世界设定/道具/信物/00_信物.md)\n", "utf8");

    // M1: 10 秒快速改稿在默认 2 秒阈值下必须检出，传入 thresholdSeconds=30 则静默通过
    const baseSec = Math.floor(Date.now() / 1000) - 200;
    for (const p of [kernelPath, decisionPath, propPath, shotPath]) {
      await fs.utimes(p, baseSec, baseSec);
    }
    await fs.utimes(scriptPath, baseSec + 10, baseSec + 10);

    const fastReport = await checkProjectFreshness(root);
    expect(fastReport.thresholdSeconds).toBe(2);
    expect(fastReport.ok).toBe(false);
    expect(fastReport.staleItems.map((i) => i.downstreamPath)).toEqual(
      expect.arrayContaining(["01_概念策划/故事内核.md", "01_概念策划/00_决策记录.md"])
    );
    expect(renderFreshnessReport(fastReport)).toContain("--threshold-seconds");

    const relaxedReport = await checkProjectFreshness(root, { thresholdSeconds: 30 });
    expect(relaxedReport.ok).toBe(true);
    expect(relaxedReport.thresholdSeconds).toBe(30);

    // M8: 仅更新 Step 2 道具设定时，绝不能反向把 Step 1（故事内核 / 决策记录）判为过期，
    // 但引用了道具设定的 00_镜头-001.md 会报过期，且建议先复核镜头文件再运行 content assemble。
    await fs.utimes(scriptPath, baseSec, baseSec);
    await fs.utimes(propPath, baseSec + 120, baseSec + 120);

    const step2Report = await checkProjectFreshness(root);
    const stalePaths = step2Report.staleItems.map((i) => i.downstreamPath);
    expect(stalePaths).not.toContain("01_概念策划/故事内核.md");
    expect(stalePaths).not.toContain("01_概念策划/00_决策记录.md");
    expect(stalePaths).toContain("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");

    const shotStale = step2Report.staleItems.find((i) => i.downstreamPath.endsWith("00_镜头-001.md"));
    expect(shotStale?.suggestion).toContain("先复核并按需更新");
    expect(shotStale?.suggestion).toContain("不会刷新本镜头文件时间");
  });

  it("supports keyframe_mode skip in verifyLibtvProject", async () => {
    const root = await makeTempProject("avw-libtv-");
    await fs.writeFile(
      path.join(root, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: none",
        "  video:",
        "    default: libtv",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "  keyframe_mode: skip"
      ].join("\n"),
      "utf8"
    );
    await fs.ensureDir(path.join(root, ".libtv"));
    await fs.writeJson(path.join(root, ".libtv/project.json"), { projectUuid: "proj-1" });
    await fs.ensureDir(path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/00_镜头总表.md"), "# 镜头总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/01_分镜总表.md"), "# 分镜总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
      "# 镜头-001\n\n- 目标时长：15秒\n",
      "utf8"
    );
    const storyboardPath = path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    await fs.writeFile(
      storyboardPath,
      [
        "# 分镜-01",
        "",
        "## 一、本段正文",
        "",
        "- **画面与动作**：老陈站在门前。",
        "",
        "## 二、关键帧",
        "",
        "无。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：老陈站在门前；无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    const issues = await verifyLibtvProject(root);
    expect(issues.some((i) => i.code === "keyframe-not-approved")).toBe(false);

    // D63：skip 模式下单镜补帧（有计划关键帧）时，必须检查提示词与审核状态。
    await fs.writeFile(
      storyboardPath,
      [
        "# 分镜-01",
        "",
        "## 一、本段正文",
        "",
        "- **画面与动作**：老陈站在门前。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：门口站立",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：老陈站在门前；无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    const skipWithKeyframeIssues = await verifyLibtvProject(root);
    expect(skipWithKeyframeIssues.some((i) => i.code === "missing-keyframe-prompt")).toBe(true);
    expect(skipWithKeyframeIssues.some((i) => i.code === "keyframe-not-approved")).toBe(true);

    // 旧非内容树 all 模式下 0 帧镜头仍必须报 keyframe-not-approved。
    await fs.writeFile(
      storyboardPath,
      [
        "# 分镜-01",
        "",
        "## 一、本段正文",
        "",
        "- **画面与动作**：老陈站在门前。",
        "",
        "## 二、关键帧",
        "",
        "无。",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：老陈站在门前；无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(root, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: none",
        "  video:",
        "    default: libtv",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "  keyframe_mode: all"
      ].join("\n"),
      "utf8"
    );
    const legacyAllIssues = await verifyLibtvProject(root);
    expect(legacyAllIssues.some((i) => i.code === "keyframe-not-approved")).toBe(true);

    // D63：内容树 all 模式下 0 帧镜头直接放行，不报 keyframe-not-approved。
    await fs.writeFile(
      path.join(root, "project.config.yaml"),
      [
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: none",
        "  video:",
        "    default: libtv",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "  keyframe_mode: all",
        "content:",
        "  format_version: 1"
      ].join("\n"),
      "utf8"
    );
    const contentTreeAllIssues = await verifyLibtvProject(root);
    expect(contentTreeAllIssues.some((i) => i.code === "keyframe-not-approved")).toBe(false);
  });

  it("exports single-source PROMPT_LINT_SUGGESTIONS and PROMPT_LINT_RULE_SET covering all lint rules", () => {
    for (const ruleId of SUPPORTED_PROMPT_LINT_RULES) {
      expect(PROMPT_LINT_RULE_SET.has(ruleId)).toBe(true);
      expect(typeof PROMPT_LINT_SUGGESTIONS[ruleId]).toBe("string");
      expect(PROMPT_LINT_SUGGESTIONS[ruleId].trim().length).toBeGreaterThan(10);
    }
  });

  it("I-04 回归：精准拦截「东南方向 / 西北角 / 西南侧 / 朝东南」等组合方位词，且不误报地域文化复合白名单词", async () => {
    const root = await makeTempProject("avw-compass-compound-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "05_视频生成/镜头组-001"));

    // 1. 组合方位词必须全部触发 prompt-compass-word
    for (const samplePhrase of ["老街东南方向", "西北角", "西南侧", "朝东南"]) {
      await fs.writeFile(
        path.join(root, "05_视频生成/镜头组-001/镜头-001.md"),
        validStep5FileContent({
          copyPrompt: `镜头1：人物顺着${samplePhrase}快步穿行，镜头平稳跟拍；无配乐、无字幕。`
        }),
        "utf8"
      );
      const res = await lintProjectPrompts({ projectRoot: root, config: null, step: 5 });
      const compassWarnings = res.warnings.filter((w) => w.code === "prompt-compass-word");
      expect(compassWarnings.length, `expected compass warning for "${samplePhrase}"`).toBeGreaterThan(0);
    }

    // 2. 地域/文化复合白名单词不得误报
    await fs.writeFile(
      path.join(root, "05_视频生成/镜头组-001/镜头-001.md"),
      validStep5FileContent({
        copyPrompt:
          "镜头1：北方冬日的东北大炕上摆着东北菜，窗外刮着西北风，老陈带着东北口音讲起东南亚与南方小镇的东方美学故事；无配乐、无字幕。"
      }),
      "utf8"
    );
    const cleanRes = await lintProjectPrompts({ projectRoot: root, config: null, step: 5 });
    expect(cleanRes.warnings.filter((w) => w.code === "prompt-compass-word")).toEqual([]);
  });

  it("P1-3/P1-4/P2-5 回归：精准拦截「院子西北面 / 朝西北面 / 街口南方向 / 往东方向走 / 从西方向走来 / 建筑北方向 / 东西方向延伸」，且饮食词与惯用语零误报", async () => {
    const root = await makeTempProject("avw-compass-p1-p2-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "none",
      keyframeMode: "skip",
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "05_视频生成/镜头组-001"));

    // 1. 必须 100% 检出的罗盘方位表达
    const mustDetect = [
      "院子西北面有窗",
      "朝西北面走去",
      "街口南方向",
      "往东方向走",
      "从西方向走来",
      "建筑北方向",
      "街道呈东西方向延伸",
      "院墙沿南北方向排布",
      "东西侧立面",
      "南北墙面"
    ];
    for (const phrase of mustDetect) {
      await fs.writeFile(
        path.join(root, "05_视频生成/镜头组-001/镜头-001.md"),
        validStep5FileContent({
          copyPrompt: `镜头1：人物经过画面，${phrase}，镜头平稳跟拍；无配乐、无字幕。`
        }),
        "utf8"
      );
      const res = await lintProjectPrompts({ projectRoot: root, config: null, step: 5 });
      const compassWarnings = res.warnings.filter((w) => w.code === "prompt-compass-word");
      expect(compassWarnings.length, `expected compass warning for "${phrase}"`).toBeGreaterThan(0);
    }

    // 2. 必须零误报的饮食词、地域文化词与日常惯用语
    await fs.writeFile(
      path.join(root, "05_视频生成/镜头组-001/镜头-001.md"),
      validStep5FileContent({
        copyPrompt:
          "镜头1：西北面馆里端上热气腾腾的西北面食，南方小镇与北方冬日的街道融合东方美学与西方古典木雕，店员伸手拿东西，老屋南北通透；无配乐、无字幕。"
      }),
      "utf8"
    );
    const cleanRes = await lintProjectPrompts({ projectRoot: root, config: null, step: 5 });
    expect(cleanRes.warnings.filter((w) => w.code === "prompt-compass-word")).toEqual([]);
  });

  it("CF1 #3: stripAvoidSuffix only removes trailing line-anchored 避免： lines", async () => {
    const root = await makeTempProject("avw-avoid-suffix-");
    await writeMinimalProjectScaffold(root, {
      imagePlatform: "nanobanana",
      keyframeMode: "on_demand",
      contentTree: true,
      agentLayout: "new2"
    });
    await fs.ensureDir(path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001"));
    await fs.writeFile(path.join(root, "03_分镜与镜头/00_镜头总表.md"), "# 镜头总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/01_分镜总表.md"), "# 分镜总表\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.writeFile(path.join(root, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(
      path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
      "# 镜头 001\n\n- 观看顺序：1\n- 目标时长：5秒\n",
      "utf8"
    );

    // Inline 「避免：」 and non-trailing 「避免：」 followed by positive prompt lines must NOT be truncated
    const sbPath = path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    await fs.writeFile(
      sbPath,
      [
        "# 分镜-01：测试",
        "",
        "## 一、本段正文（画面与动作）",
        "人物站在屋内。",
        "",
        "## 二、关键帧",
        "",
        "### 关键帧 01",
        "- 对应分镜：1",
        "```text",
        "避免：水印",
        "镜头向右推，朝北方向，为避免：穿帮，不要出现现代建筑。",
        "```",
        "",
        "## 三、视频提示词",
        "```text",
        "镜头1：人物微笑，无配乐、无字幕。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
    const nonTrailingRes = await lintProjectPrompts({ projectRoot: root, config: null, step: 4 });
    expect(nonTrailingRes.warnings.some((w) => w.code === "prompt-compass-word")).toBe(true);
    expect(nonTrailingRes.warnings.some((w) => w.code === "prompt-negative-in-positive")).toBe(true);

    // Trailing line-anchored 「避免：」 lines SHOULD be stripped cleanly
    await fs.writeFile(
      sbPath,
      [
        "# 分镜-01：测试",
        "",
        "## 一、本段正文（画面与动作）",
        "人物站在屋内。",
        "",
        "## 二、关键帧",
        "",
        "### 关键帧 01",
        "- 对应分镜：1",
        "```text",
        "画面明亮柔和，人物微笑。",
        "避免：水印、不要多余手指",
        "- 避免：北方向现代建筑",
        "```",
        "",
        "## 三、视频提示词",
        "```text",
        "镜头1：人物微笑，无配乐、无字幕。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
    const trailingRes = await lintProjectPrompts({ projectRoot: root, config: null, step: 4 });
    expect(trailingRes.warnings.filter((w) => w.code === "prompt-compass-word")).toEqual([]);
    expect(trailingRes.warnings.filter((w) => w.code === "prompt-negative-in-positive")).toEqual([]);
  });
});
