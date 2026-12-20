import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import {
  assembleShotVideoPrompt,
  buildContentTree,
  parseShotDocument,
  parseStoryboardDocument,
  renderAutoBlock,
  renderManualBlock,
  shotCreativeDuration,
} from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { verifyProject } from "../src/lib/verify.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await fs.remove(root);
});

async function createContentProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-storyboard-fields-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "storyboard-fields",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
  return path.join(root, "storyboard-fields");
}

async function write(projectRoot: string, relPath: string, content: string): Promise<void> {
  const absolute = path.join(projectRoot, relPath);
  await fs.ensureDir(path.dirname(absolute));
  await fs.writeFile(absolute, content, "utf8");
}

const FENCE = "```";

function segmentText(fields: Record<string, string>): string {
  return [
    "# 分镜-01：递纸条",
    "",
    "## 一、本段正文（画面与动作）",
    "",
    ...Object.entries(fields).map(([label, value]) => `- ${label}：${value}`),
    "",
    "## 二、关键帧",
    "",
    "本段没有独立关键帧。",
    "",
    "## 三、视频提示词片段",
    "",
    FENCE + "text",
    "镜头1：近景，镜头缓慢向木案推进；主体1接过纸条后抬头。",
    FENCE,
    "",
  ].join("\n");
}

function shotText(options: { introduction?: string; before?: string; after?: string } = {}): string {
  return [
    "# 镜头 001：清晨前的邀请",
    "",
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
    ...(options.introduction === undefined ? [] : [renderManualBlock("整镜介绍", options.introduction), ""]),
    renderManualBlock("视频提示词前段", options.before ?? "素材绑定：@沈安三视图、@小满三视图。"),
    "",
    renderAutoBlock("镜头段拼装", "（待拼装）"),
    "",
    renderManualBlock("视频提示词后段", options.after ?? "东方小镇电影感，无配乐、无字幕。"),
    "",
  ].join("\n");
}

const NEW_FIELDS = {
  "景别": "近中景",
  "机位与角度": "室内侧面低机位，略仰",
  "画面与动作": "沈安低头缝伞，小满把湿纸条递到桌边。",
  "运镜类型": "推镜头",
  "运镜描述": "镜头缓慢向木案推进",
  "声音": "线绳摩擦、门轴轻响",
  "分镜时长": "12 秒",
};

describe("分镜可读字段与整镜介绍", () => {
  test("规范字段解析为结构化值，时长读成整数秒", () => {
    const document = parseStoryboardDocument("分镜-01.md", segmentText(NEW_FIELDS));
    expect(document.segmentFields).toEqual({
      shotSize: "近中景",
      camera: "室内侧面低机位，略仰",
      action: "沈安低头缝伞，小满把湿纸条递到桌边。",
      movementType: "推镜头",
      movement: "镜头缓慢向木案推进",
      sound: "线绳摩擦、门轴轻响",
      durationText: "12 秒",
      durationSeconds: 12,
    });
    expect(document.ambiguousFields).toEqual([]);
  });

  test("旧写法按能可靠对应的字段读取；重复字段读取为缺口并记录歧义", () => {
    const legacy = parseStoryboardDocument("分镜-01.md", segmentText({
      "景别与视角": "中景正面",
      "拍法": "缓慢摇移",
      "声音提示": "风声",
      "景别": "近景",
    }));
    expect(legacy.segmentFields.shotSize).toBeNull();
    expect(legacy.ambiguousFields).toContain("景别");
    expect(legacy.segmentFields.movementType).toBe("缓慢摇移");
    expect(legacy.segmentFields.sound).toBe("风声");
  });

  test("整镜介绍在素材绑定之后、分镜片段之前只出现一次", () => {
    const shot = parseShotDocument("00_镜头-001.md", shotText({ introduction: "小满把纸条递给沈安，沈安抬头看向窗外云灯。" }));
    const segment = parseStoryboardDocument("分镜-01.md", segmentText(NEW_FIELDS));
    expect(shot.introductionSource).toBe("block");
    const assembly = assembleShotVideoPrompt(shot, [segment]);
    const text = assembly.text ?? "";
    const beforeAt = text.indexOf("素材绑定");
    const introAt = text.indexOf("小满把纸条递给沈安");
    const segmentAt = text.indexOf("镜头1：");
    expect(beforeAt).toBeGreaterThanOrEqual(0);
    expect(introAt).toBeGreaterThan(beforeAt);
    expect(segmentAt).toBeGreaterThan(introAt);
    expect(text.split("小满把纸条递给沈安").length - 1).toBe(1);
  });

  test("旧稿总体生成任务留在前段时不重复插入；整镜介绍区块与同一段文字并存时也不重复", () => {
    const legacyShot = parseShotDocument("00_镜头-001.md", shotText({ before: "素材绑定：@沈安三视图。\n\n总体生成任务：沈安接住纸条后抬头。" }));
    const segment = parseStoryboardDocument("分镜-01.md", segmentText(NEW_FIELDS));
    expect(legacyShot.introductionSource).toBeNull();
    const legacyText = assembleShotVideoPrompt(legacyShot, [segment]).text ?? "";
    expect(legacyText.split("沈安接住纸条后抬头").length - 1).toBe(1);

    const duplicated = parseShotDocument("00_镜头-001.md", shotText({ introduction: "沈安接住纸条后抬头。", before: "素材绑定：@沈安三视图。\n\n总体生成任务：沈安接住纸条后抬头。" }));
    const text = assembleShotVideoPrompt(duplicated, [segment]).text ?? "";
    expect(text.split("沈安接住纸条后抬头").length - 1).toBe(1);
  });

  test("段时长齐全时合计为 30 秒；缺一段时保留原目标并标出缺口", () => {
    const shot = parseShotDocument("00_镜头-001.md", shotText());
    const first = parseStoryboardDocument("分镜-01.md", segmentText({ ...NEW_FIELDS, "分镜时长": "15 秒" }));
    const second = parseStoryboardDocument("分镜-02.md", segmentText({ ...NEW_FIELDS, "分镜时长": "15 秒" }));
    expect(shotCreativeDuration(shot, [first, second])).toMatchObject({ seconds: 30, complete: true, missingCount: 0, source: "segments" });
    const missing = parseStoryboardDocument("分镜-02.md", segmentText({ ...NEW_FIELDS, "分镜时长": "待补充" }));
    expect(shotCreativeDuration(shot, [first, missing])).toMatchObject({ seconds: 15, complete: false, missingCount: 1, source: "target" });
  });
});

describe("内容树：合法空节点", () => {
  test("空场、空组与空镜头都是待补齐，整理不写占位提示词，verify 仍报缺项", async () => {
    const projectRoot = await createContentProject();
    await write(projectRoot, "03_分镜与镜头/场-001/00_场总览.md", "# 场-001 场总览\n\n## 所属镜头组\n\n" + renderAutoBlock("场镜头组表", "| a |\n| --- |") + "\n");
    await write(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md", "# 镜头组-001 镜头组总览\n\n## 所属镜头\n\n" + renderAutoBlock("组镜头表", "| a |\n| --- |") + "\n");
    await write(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md", shotText());
    await write(projectRoot, "03_分镜与镜头/场-002/00_场总览.md", "# 场-002 场总览\n\n## 所属镜头组\n\n" + renderAutoBlock("场镜头组表", "| a |\n| --- |") + "\n");
    await write(projectRoot, "03_分镜与镜头/场-001/镜头组-002/00_镜头组总览.md", "# 镜头组-002 镜头组总览\n\n## 所属镜头\n\n" + renderAutoBlock("组镜头表", "| a |\n| --- |") + "\n");

    const tree = await buildContentTree(projectRoot);
    expect(tree.issues.filter((issue) => issue.code === "content-tree-pending")).toHaveLength(3);
    expect(tree.issues.filter((issue) => issue.code === "content-identity-invalid")).toEqual([]);

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.ok).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频生成/场-001/镜头组-001/镜头-001.md"))).toBe(false);
    const step5Sheet = await fs.readFile(path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"), "utf8");
    expect(step5Sheet).not.toContain("shot=shot-001");

    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.map((issue) => issue.code)).toContain("content-tree-pending");
  });
});
