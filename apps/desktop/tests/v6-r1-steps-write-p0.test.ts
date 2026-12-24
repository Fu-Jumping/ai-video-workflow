// V6-R1B P0 专项回归测试：覆盖 F-P0-03（$ 替换防裂文）、F-P0-04（Step 2 括号字段解析与写回不重复/不互覆）、
// F-P0-05（Step 2 安全改名保留后缀、$ 安全、多文件失败自动逆序回滚与快照恢复）。
// 全程使用系统临时目录离线执行，零真实外呼、零真实付费额度消耗。
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { createProject } from "cranefilm/lib/init";
import { verifyProject } from "cranefilm/lib/verify";

import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { sha256Of } from "../src/service/project/diff-engine.js";
import {
  readStep4Workspace,
  readStep5Workspace,
  saveStep4Prompt,
  saveStep5Prompt,
} from "../src/service/project/prompt-workspace.js";
import {
  readStep2SettingsWorkspace,
  saveStep2SettingEntity,
  SettingEntityError,
} from "../src/service/project/setting-entities-service.js";
import {
  applySettingRename,
  previewSettingRename,
  restoreSettingRenameSnapshot,
  SettingRenameError,
} from "../src/service/project/setting-rename.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { saveStoryboard } from "../src/service/project/storyboard-write.js";
import { createStructureEditor } from "../src/service/project/structure-editor.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { splitSettingFieldLabel } from "../src/ui/pages/steps/settings-workspace.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

const CHR_ID = "chr-111111111111111111111111";
const SCN_ID = "scn-222222222222222222222222";
const PROP_ID = "prop-333333333333333333333333";

const fixtures: HealthCheckFixture[] = [];
const extraTempDirs: string[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function seedRenameProject(prefix: string): Promise<string> {
  const sandbox = path.join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(sandbox, { recursive: true });
  extraTempDirs.push(sandbox);

  const projectRoot = await createProject({
    targetRoot: sandbox,
    projectName: "r1b-p0-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });

  await writeFile(
    path.join(projectRoot, "01_概念策划/剧本.md"),
    [
      "# 老茶馆旧事",
      "",
      "## 类型",
      "",
      "写实短片",
      "",
      "## 一句话故事",
      "",
      "老陈在老茶馆修好祖传黄铜钳。",
      "",
      "## 第 1 场 老茶馆",
      "",
      `[@老陈三视图](ref:${CHR_ID}) 在 [@老茶馆场景图](ref:${SCN_ID}) 拿起 [@黄铜钳道具图](ref:${PROP_ID})。`,
      `旁白提到 [@老陈](ref:${CHR_ID}) 的日常装束 [@老陈_雨夜三视图](ref:${CHR_ID})。`,
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定/角色/老陈"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"),
    [
      "# 老陈",
      `- ID：${CHR_ID}`,
      "- 核心身份与概述（简版）：古董店老掌柜",
      "- 主角色：是",
      "- 三视图引用：@老陈三视图",
      "- 多装束参考映射（一图一标记，按需填写）：",
      "  - `` `@老陈_雨夜三视图` `` → `老陈_雨夜.png`",
      "- 随身物件（示例：折扇）：竹骨折扇",
      "- 基础外观提示词（中文）：旧外观提示词",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定/场景/老茶馆"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定/场景/老茶馆/00_老茶馆.md"),
    [
      "# 老茶馆",
      `- ID：${SCN_ID}`,
      "- 空间概述：二层临河木结构老茶馆",
      "- 空间位置：早市东口青石桥头",
      "- 需要场景图：是",
      "- 场景图引用：@老茶馆场景图",
      "- 多机位 / 多状态参考映射（一图一标记，按需填写）：",
      "  - `` `@老茶馆_正门机位场景图` `` → `茶馆_正门.png`",
      "- 基础场景提示词（中文）：旧场景提示词",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定/道具/黄铜钳"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定/道具/黄铜钳/00_黄铜钳.md"),
    [
      "# 黄铜钳",
      `- ID：${PROP_ID}`,
      "- 需要道具图：是",
      "- 道具图引用：@黄铜钳道具图",
      "- 道具概述：老式弯嘴黄铜钳",
      "- 外观与材质提示词：氧化黄铜弯嘴钳",
      "",
    ].join("\n"),
    "utf8",
  );

  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await mkdir(shotDir, { recursive: true });
  await writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：茶馆开窗",
      "",
      "> 所属场与组：场-001 ｜ 镜头组-001",
      "- 对应剧本：`01_概念策划/剧本.md`（11-15）",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=整镜介绍 -->",
      "```text",
      `[@老陈三视图](ref:${CHR_ID}) 站在 [@老茶馆场景图](ref:${SCN_ID}) 窗前擦拭 [@黄铜钳道具图](ref:${PROP_ID})。`,
      "```",
      "<!-- avw:manual:end name=整镜介绍 -->",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：开窗看雾",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别：中景",
      "- 机位与角度：平视室内",
      `- 画面与动作：[@老陈三视图](ref:${CHR_ID}) 换穿 [@老陈_雨夜三视图](ref:${CHR_ID})，在 [@老茶馆场景图](ref:${SCN_ID})（机位参考 [@老茶馆_正门机位场景图](ref:${SCN_ID})）推开木窗，手持 [@黄铜钳道具图](ref:${PROP_ID})。`,
      "- 运镜类型：固定",
      "- 运镜描述：机位保持稳定",
      "- 声音：木窗推开声与清晨鸟鸣",
      "- 分镜时长：6 秒",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：推窗刹那",
      "",
      "```text",
      `Medium shot of [@老陈三视图](ref:${CHR_ID}) inside [@老茶馆场景图](ref:${SCN_ID}) holding [@黄铜钳道具图](ref:${PROP_ID}).`,
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      `镜头1：中景，[@老陈三视图](ref:${CHR_ID}) 在 [@老茶馆场景图](ref:${SCN_ID}) 推开木窗，机位保持稳定。`,
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  expect(assembled.ok).toBe(true);
  return projectRoot;
}

describe("V6-R1B F-P0-03：$ 特殊替换序列写入防护（Step 4/5 提示词与 Step 3 镜头/结构改名）", () => {
  it("Step 4 与 Step 5 提示词保存含 $2 / $& / $` / $' / $$ 时代码围栏完好且重载原文一致", async () => {
    const fixture = await createHealthCheckFixture("r1b-p0-03-prompts");
    fixtures.push(fixture);
    const sbPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbRaw = await readFile(sbPath, "utf8");
    await writeFile(sbPath, sbRaw.replace("## 二、本段关键帧", "- 分镜时长：5 秒\n\n## 二、本段关键帧"), "utf8");
    await assembleContentTree(fixture.projectRoot, { force: true, skipBackup: true });

    const trickyPrompt = "价格 $2 与原句 $& 和 $` 和 $' 和 $$ 测试，清晨光影。";

    const step4Saved = await saveStep4Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      keyframeId: "keyframe-01",
      assembledPrompt: trickyPrompt,
      manualEdit: true,
    });
    expect(step4Saved.keyframe.relPath).toBe("04_关键帧生成/00_图片发片提示词总单.md");
    const step4Disk = await readFile(path.join(fixture.projectRoot, step4Saved.keyframe.relPath), "utf8");
    expect(step4Disk).toContain(trickyPrompt);
    // 每个代码块成对闭合（偶数量 ``` 围栏），绝不被 $2 提前插入闭合围栏撕裂文档
    const step4FenceCount = (step4Disk.match(/^```/gmu) ?? []).length;
    expect(step4FenceCount % 2).toBe(0);
    expect(step4FenceCount).toBeGreaterThanOrEqual(2);
    const step4Reloaded = await readStep4Workspace(fixture.projectRoot);
    expect(step4Reloaded.shots[0]!.keyframes[0]!.manualText).toBe(trickyPrompt);
    expect(step4Reloaded.shots[0]!.keyframes[0]!.copyablePromptSection).toBe(trickyPrompt);

    const step5Saved = await saveStep5Prompt(fixture.projectRoot, {
      shotId: "shot-001",
      assembledPrompt: trickyPrompt,
      manualEdit: true,
    });
    expect(step5Saved.shot.relPath).toBe("05_视频生成/00_视频发片提示词总单.md");
    const step5Disk = await readFile(path.join(fixture.projectRoot, step5Saved.shot.relPath), "utf8");
    expect(step5Disk).toContain(trickyPrompt);
    const step5FenceCount = (step5Disk.match(/^```/gmu) ?? []).length;
    expect(step5FenceCount % 2).toBe(0);
    expect(step5FenceCount).toBeGreaterThanOrEqual(2);
    const step5Reloaded = await readStep5Workspace(fixture.projectRoot);
    expect(step5Reloaded.shots[0]!.manualText).toBe(trickyPrompt);
    expect(step5Reloaded.shots[0]!.copyablePromptSection).toBe(trickyPrompt);
    const overridesDisk = JSON.parse(await readFile(path.join(fixture.projectRoot, ".cranefilm/shot-overrides.json"), "utf8")) as {
      shots: Record<string, { keyframes?: Array<{ manualPrompt?: string }>; video?: { manualPrompt?: string } }>;
    };
    expect(overridesDisk.shots["shot-001"]?.keyframes?.[0]?.manualPrompt).toBe(trickyPrompt);
    expect(overridesDisk.shots["shot-001"]?.video?.manualPrompt).toBe(trickyPrompt);
  });

  it("Step 3 镜头标题、分镜标题与结构语境含 $2 / $& / $` / $' 时保存与改名不裂文", async () => {
    const fixture = await createHealthCheckFixture("r1b-p0-03-step3");
    fixtures.push(fixture);
    const trickyTitle = "特惠 $2 镜头 $& $` $' $$";
    const trickySceneTitle = "场$2$&$'$`$$";
    const trickyContext = "价格 $2 与 $& 语境 $` $'";

    // 1. storyboard-write.ts replaceShotName
    const source = await createCliProjectDataSource(fixture.projectRoot);
    const review = await readStoryboardReview(fixture.projectRoot, source.snapshot);
    const shot = review.scenes[0]!.groups[0]!.shots[0]!;
    const baseline = {
      summarySha256: shot.summarySha256,
      segments: shot.segments.map((seg) => ({ relPath: seg.relPath, sha256: seg.sha256 })),
    };
    const saved = await saveStoryboard(fixture.projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: { name: trickyTitle },
      segments: [],
    });
    expect(saved.receipt.status, saved.receipt.error).toBe("success");
    const summaryDisk = await readFile(path.join(fixture.projectRoot, shot.summaryRelPath), "utf8");
    expect(summaryDisk.split(/\r?\n/u)[0]).toBe(`# 镜头 001：${trickyTitle}`);
    expect(saved.shot?.name).toBe(trickyTitle);

    // 2. structure-file-plan.ts rewriteStoryboard & replaceLabel
    const editor = createStructureEditor(fixture.projectRoot);
    const snap = await readStructureSnapshot(fixture.projectRoot);
    const sceneNode = snap.nodes.find((n) => n.kind === "scene")!;
    const boardNode = snap.nodes.find((n) => n.kind === "storyboard")!;
    const preview = await editor.prepare([
      { type: "rename", nodeId: sceneNode.id, name: trickySceneTitle },
      { type: "rename", nodeId: boardNode.id, name: trickyTitle },
      { type: "set-context", nodeId: boardNode.id, context: trickyContext },
    ]);
    const receipt = await editor.apply({
      previewId: preview.id,
      fingerprint: preview.fingerprint,
      confirmationScope: preview.confirmationScope,
    });
    expect(receipt.status, receipt.error).toBe("success");
    const sceneDisk = await readFile(path.join(fixture.projectRoot, sceneNode.relPath), "utf8");
    const boardDisk = await readFile(path.join(fixture.projectRoot, boardNode.relPath), "utf8");
    expect(sceneDisk.split(/\r?\n/u)[0]).toContain(trickySceneTitle);
    expect(boardDisk.split(/\r?\n/u)[0]).toBe(`# 分镜-01：${trickyTitle}`);
    expect(boardDisk).toContain(`> 内容语境：${trickyContext}`);

    // 再次修改已有内容语境（命中 replaceLabel 已存在分支）仍不得裂文
    const snap2 = await readStructureSnapshot(fixture.projectRoot);
    const boardNode2 = snap2.nodes.find((n) => n.kind === "storyboard")!;
    const updatedContext = "第二版 $2 与 $& 语境 $` $'";
    const preview2 = await editor.prepare([
      { type: "set-context", nodeId: boardNode2.id, context: updatedContext },
    ]);
    const receipt2 = await editor.apply({
      previewId: preview2.id,
      fingerprint: preview2.fingerprint,
      confirmationScope: preview2.confirmationScope,
    });
    expect(receipt2.status, receipt2.error).toBe("success");
    const boardDisk2 = await readFile(path.join(fixture.projectRoot, boardNode2.relPath), "utf8");
    expect(boardDisk2).toContain(`> 内容语境：${updatedContext}`);
    expect(boardDisk2).not.toContain(trickyContext);
  });
});

describe("V6-R1B F-P0-04：Step 2 长括号字段解析、提示词/概述原地写回、多概述互覆与标签拆分", () => {
  it("读取并原地保存含括号冒号的字段与带括号后缀的提示词/概述，不重复建行也不静默回退", async () => {
    const projectRoot = await seedRenameProject("avw-r1b-p0-04");

    const ws1 = await readStep2SettingsWorkspace(projectRoot);
    const laoChen = ws1.groups.find((g) => g.category === "character")!.entities[0]!;
    expect(laoChen.fields.find((f) => f.label === "随身物件（示例：折扇）")?.value).toBe("竹骨折扇");
    expect(laoChen.overview).toBe("古董店老掌柜");
    expect(laoChen.basePrompt).toBe("旧外观提示词");

    // 1. 通过 fields 修改带括号提示词并故意附带过期 basePrompt：必须原地更新带括号行且不重复建无括号行
    await saveStep2SettingEntity(projectRoot, {
      entityId: CHR_ID,
      fields: [
        { label: "随身物件（示例：折扇）", value: "檀木折扇" },
        { label: "基础外观提示词（中文）", value: "新外观提示词" },
      ],
      basePrompt: "旧外观提示词",
      overview: "古董店老掌柜",
    });

    const roleMd1 = await readFile(path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"), "utf8");
    expect(roleMd1).toContain("- 随身物件（示例：折扇）：檀木折扇");
    expect(roleMd1).toContain("- 基础外观提示词（中文）：新外观提示词");
    expect(roleMd1.match(/基础外观提示词/gu)?.length).toBe(1);
    expect(roleMd1.match(/核心身份与概述/gu)?.length).toBe(1);
    expect(roleMd1).not.toContain("旧外观提示词");

    const ws2 = await readStep2SettingsWorkspace(projectRoot);
    const laoChen2 = ws2.groups.find((g) => g.category === "character")!.entities[0]!;
    expect(laoChen2.basePrompt).toBe("新外观提示词");
    expect(laoChen2.fields.find((f) => f.label === "随身物件（示例：折扇）")?.value).toBe("檀木折扇");

    // 2. 直接通过 basePrompt 与 overview 顶层参数修改，同样必须原地更新原有带括号行而不追加无括号行
    await saveStep2SettingEntity(projectRoot, {
      entityId: CHR_ID,
      overview: "古董铺资深老掌柜",
      basePrompt: "再次更新的外观提示词",
    });
    const roleMd2 = await readFile(path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"), "utf8");
    expect(roleMd2).toContain("- 核心身份与概述（简版）：古董铺资深老掌柜");
    expect(roleMd2).toContain("- 基础外观提示词（中文）：再次更新的外观提示词");
    expect(roleMd2.match(/核心身份与概述/gu)?.length).toBe(1);
    expect(roleMd2.match(/基础外观提示词/gu)?.length).toBe(1);

    const ws3 = await readStep2SettingsWorkspace(projectRoot);
    const laoChen3 = ws3.groups.find((g) => g.category === "character")!.entities[0]!;
    expect(laoChen3.overview).toBe("古董铺资深老掌柜");
    expect(laoChen3.basePrompt).toBe("再次更新的外观提示词");

    // 3. NB-1：严禁新建未闭合括号键名，但原磁盘已存在的历史未闭合括号键名允许原地保留不阻塞保存
    const newUnclosedErr = await saveStep2SettingEntity(projectRoot, {
      entityId: CHR_ID,
      fields: [{ label: "新建字段（未闭合说明", value: "不应落盘" }],
    }).catch((err: unknown) => err);
    expect(newUnclosedErr).toBeInstanceOf(SettingEntityError);
    expect((newUnclosedErr as SettingEntityError).code).toBe("invalid-input");

    const rolePath = path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md");
    await writeFile(
      rolePath,
      `${(await readFile(rolePath, "utf8")).trimEnd()}\n- 说话方式（未闭合提示说明：语速偏慢\n`,
      "utf8",
    );
    await saveStep2SettingEntity(projectRoot, {
      entityId: CHR_ID,
      fields: [
        { label: "说话方式（未闭合提示说明", value: "语速沉稳" },
        { label: "基础外观提示词（中文）", value: "兼容历史未闭合后更新提示词" },
      ],
    });
    const roleMdLegacy = await readFile(rolePath, "utf8");
    expect(roleMdLegacy).toContain("- 说话方式（未闭合提示说明：语速沉稳");
    expect(roleMdLegacy).toContain("- 基础外观提示词（中文）：兼容历史未闭合后更新提示词");
  });

  it("场景同时包含空间概述与空间位置时，编辑顶部概述不覆写空间位置", async () => {
    const projectRoot = await seedRenameProject("avw-r1b-p0-04-multi-ov");

    const wsBefore = await readStep2SettingsWorkspace(projectRoot);
    const teahouse = wsBefore.groups.find((g) => g.category === "scene")!.entities[0]!;
    expect(teahouse.overview).toBe("二层临河木结构老茶馆");
    expect(teahouse.fields.find((f) => f.label === "空间位置")?.value).toBe("早市东口青石桥头");

    await saveStep2SettingEntity(projectRoot, {
      entityId: SCN_ID,
      overview: "翻修后的临河木质老茶馆",
    });

    const sceneMd = await readFile(path.join(projectRoot, "02_世界设定/场景/老茶馆/00_老茶馆.md"), "utf8");
    expect(sceneMd).toContain("- 空间概述：翻修后的临河木质老茶馆");
    expect(sceneMd).toContain("- 空间位置：早市东口青石桥头");

    const wsAfter = await readStep2SettingsWorkspace(projectRoot);
    const teahouseAfter = wsAfter.groups.find((g) => g.category === "scene")!.entities[0]!;
    expect(teahouseAfter.overview).toBe("翻修后的临河木质老茶馆");
    expect(teahouseAfter.fields.find((f) => f.label === "空间位置")?.value).toBe("早市东口青石桥头");
  });

  it("splitSettingFieldLabel 正确拆分嵌套括号与尾缀文本且保留别名映射", () => {
    expect(splitSettingFieldLabel("服装（日常（春季））与配饰")).toEqual({
      shortLabel: "服装与配饰",
      hint: "日常（春季）",
    });
    expect(splitSettingFieldLabel("随身物件（示例：折扇）")).toEqual({
      shortLabel: "随身物件",
      hint: "示例：折扇",
    });
    expect(splitSettingFieldLabel("服装（日常）与配饰（冬季）")).toEqual({
      shortLabel: "服装与配饰",
      hint: "日常；冬季",
    });
    expect(splitSettingFieldLabel("基础外观提示词（中文（写实））")).toEqual({
      shortLabel: "基础外观提示词",
      hint: "中文（写实）",
    });
    expect(splitSettingFieldLabel("语音合成同音字映射表（方言（东北））")).toEqual({
      shortLabel: "同音字映射",
      hint: "语音合成同音字映射表（方言（东北））",
    });
  });
});

describe("V6-R1B F-P0-05：Step 2 安全改名后缀保留、$ 防裂文、失败自动逆序回滚与快照恢复", () => {
  it("改名保留三视图/场景图/道具图与自定义装束后缀，assemble 与 verify 全绿；含 $`/$& 改名不裂文", async () => {
    const projectRoot = await seedRenameProject("avw-r1b-p0-05-suffix");

    // 1. 角色改名：老陈 -> 陈掌柜
    const chrPreview = await previewSettingRename(projectRoot, { entityId: CHR_ID, newName: "陈掌柜" });
    const chrReceipt = await applySettingRename(projectRoot, {
      previewId: chrPreview.previewId,
      expectedFingerprints: Object.fromEntries(chrPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(chrReceipt.assembledOk).toBe(true);

    // 2. 场景改名：老茶馆 -> 江南茶馆
    const scnPreview = await previewSettingRename(projectRoot, { entityId: SCN_ID, newName: "江南茶馆" });
    const scnReceipt = await applySettingRename(projectRoot, {
      previewId: scnPreview.previewId,
      expectedFingerprints: Object.fromEntries(scnPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(scnReceipt.assembledOk).toBe(true);

    // 3. 道具改名：黄铜钳 -> 老铜钳
    const propPreview = await previewSettingRename(projectRoot, { entityId: PROP_ID, newName: "老铜钳" });
    const propReceipt = await applySettingRename(projectRoot, {
      previewId: propPreview.previewId,
      expectedFingerprints: Object.fromEntries(propPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(propReceipt.assembledOk).toBe(true);

    expect(existsSync(path.join(projectRoot, "02_世界设定/角色/老陈"))).toBe(false);
    const roleAfter = await readFile(path.join(projectRoot, "02_世界设定/角色/陈掌柜/00_陈掌柜.md"), "utf8");
    expect(roleAfter).toContain("# 陈掌柜");
    expect(roleAfter).toContain("- 三视图引用：@陈掌柜三视图");
    expect(roleAfter).toContain("`@陈掌柜_雨夜三视图`");
    expect(roleAfter).not.toContain("@老陈_雨夜三视图");

    expect(existsSync(path.join(projectRoot, "02_世界设定/场景/老茶馆"))).toBe(false);
    const sceneAfter = await readFile(path.join(projectRoot, "02_世界设定/场景/江南茶馆/00_江南茶馆.md"), "utf8");
    expect(sceneAfter).toContain("# 江南茶馆");
    expect(sceneAfter).toContain("- 场景图引用：@江南茶馆场景图");
    expect(sceneAfter).toContain("`@江南茶馆_正门机位场景图`");
    expect(sceneAfter).not.toContain("@老茶馆_正门机位场景图");

    expect(existsSync(path.join(projectRoot, "02_世界设定/道具/黄铜钳"))).toBe(false);
    const propAfter = await readFile(path.join(projectRoot, "02_世界设定/道具/老铜钳/00_老铜钳.md"), "utf8");
    expect(propAfter).toContain("# 老铜钳");
    expect(propAfter).toContain("- 道具图引用：@老铜钳道具图");
    expect(propAfter).not.toContain("@黄铜钳道具图");

    const scriptAfter = await readFile(path.join(projectRoot, "01_概念策划/剧本.md"), "utf8");
    expect(scriptAfter).toContain(`[@陈掌柜三视图](ref:${CHR_ID})`);
    expect(scriptAfter).toContain(`[@陈掌柜_雨夜三视图](ref:${CHR_ID})`);
    expect(scriptAfter).toContain(`[@陈掌柜](ref:${CHR_ID})`);
    expect(scriptAfter).toContain(`[@江南茶馆场景图](ref:${SCN_ID})`);
    expect(scriptAfter).toContain(`[@老铜钳道具图](ref:${PROP_ID})`);

    const segAfter = await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"), "utf8");
    expect(segAfter).toContain(`[@陈掌柜三视图](ref:${CHR_ID})`);
    expect(segAfter).toContain(`[@陈掌柜_雨夜三视图](ref:${CHR_ID})`);
    expect(segAfter).toContain(`[@江南茶馆场景图](ref:${SCN_ID})`);
    expect(segAfter).toContain(`[@江南茶馆_正门机位场景图](ref:${SCN_ID})`);
    expect(segAfter).toContain(`[@老铜钳道具图](ref:${PROP_ID})`);

    // assemble 渲染后的 Step 4/5 必须产出合法 @陈掌柜三视图 / @陈掌柜_雨夜三视图 / @江南茶馆场景图 / @江南茶馆_正门机位场景图 且 verify 零报错
    const step4After = await readFile(path.join(projectRoot, "04_关键帧生成/00_图片发片提示词总单.md"), "utf8");
    expect(step4After).toContain("@陈掌柜三视图");
    expect(step4After).toContain("@陈掌柜_雨夜三视图");
    expect(step4After).toContain("@江南茶馆场景图");
    expect(step4After).toContain("@江南茶馆_正门机位场景图");
    expect(step4After).not.toContain("@老陈三视图");
    expect(step4After).not.toContain("@老陈_雨夜三视图");
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.filter((i) =>
      i.code === "missing-character-triview"
      || i.code === "missing-scene-reference-image"
      || i.code === "undeclared-reference-asset"
      || i.code.includes("setting-id"),
    )).toEqual([]);

    // 4. 新名含 $` 与 $& 时，Step 2 三视图引用行与下游 ref 链接均不得裂文
    const dollarBacktickName = "老$`陈";
    const p1 = await previewSettingRename(projectRoot, { entityId: CHR_ID, newName: dollarBacktickName });
    await applySettingRename(projectRoot, {
      previewId: p1.previewId,
      expectedFingerprints: Object.fromEntries(p1.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    const roleDollar1 = await readFile(path.join(projectRoot, `02_世界设定/角色/${dollarBacktickName}/00_${dollarBacktickName}.md`), "utf8");
    expect(roleDollar1).toContain(`# ${dollarBacktickName}`);
    expect(roleDollar1).toContain(`- 三视图引用：@${dollarBacktickName}三视图`);
    const segDollar1 = await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"), "utf8");
    expect(segDollar1).toContain(`[@${dollarBacktickName}三视图](ref:${CHR_ID})`);

    const dollarAmpName = "老$&陈";
    const p2 = await previewSettingRename(projectRoot, { entityId: CHR_ID, newName: dollarAmpName });
    await applySettingRename(projectRoot, {
      previewId: p2.previewId,
      expectedFingerprints: Object.fromEntries(p2.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    const roleDollar2 = await readFile(path.join(projectRoot, `02_世界设定/角色/${dollarAmpName}/00_${dollarAmpName}.md`), "utf8");
    expect(roleDollar2).toContain(`# ${dollarAmpName}`);
    expect(roleDollar2).toContain(`- 三视图引用：@${dollarAmpName}三视图`);
    const segDollar2 = await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"), "utf8");
    expect(segDollar2).toContain(`[@${dollarAmpName}三视图](ref:${CHR_ID})`);
  });

  it("多文件写盘在第 2 个文件抛错时自动逆序回滚前序文件，且 restoreSettingRenameSnapshot 可完整恢复并拦截路径穿越", async () => {
    const projectRoot = await seedRenameProject("avw-r1b-p0-05-rollback");

    const preview = await previewSettingRename(projectRoot, { entityId: CHR_ID, newName: "陈掌柜" });
    expect(preview.files.length).toBeGreaterThanOrEqual(3);

    const beforeByRel = new Map<string, string>();
    for (const file of preview.files) {
      beforeByRel.set(file.relPath, await readFile(path.join(projectRoot, file.relPath), "utf8"));
    }

    // 1. 模拟第 2 个文件写盘失败 -> 必须抛 SettingRenameError 且第 1 个已写文件被自动逆序回滚为 before 原文
    const failedErr = await applySettingRename(
      projectRoot,
      {
        previewId: preview.previewId,
        expectedFingerprints: Object.fromEntries(preview.files.map((f) => [f.relPath, f.beforeSha256])),
      },
      {
        beforeWriteFile: ({ index }) => {
          if (index === 1) throw new Error("模拟磁盘写入中断");
        },
      },
    ).catch((err: unknown) => err);

    expect(failedErr).toBeInstanceOf(SettingRenameError);
    expect((failedErr as SettingRenameError).code).toBe("rename-write-failed");
    expect((failedErr as SettingRenameError).message).toContain("已自动回滚");
    for (const [relPath, original] of beforeByRel.entries()) {
      expect(await readFile(path.join(projectRoot, relPath), "utf8")).toBe(original);
    }

    // 2. 完整应用一次改名，再调用 restoreSettingRenameSnapshot 完整恢复回改前原貌
    const cleanPreview = await previewSettingRename(projectRoot, { entityId: CHR_ID, newName: "陈掌柜" });
    const receipt = await applySettingRename(projectRoot, {
      previewId: cleanPreview.previewId,
      expectedFingerprints: Object.fromEntries(cleanPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(receipt.assembledOk).toBe(true);
    expect(existsSync(path.join(projectRoot, "02_世界设定/角色/老陈"))).toBe(false);
    expect(await readFile(path.join(projectRoot, "02_世界设定/角色/陈掌柜/00_陈掌柜.md"), "utf8")).toContain("# 陈掌柜");

    const restored = await restoreSettingRenameSnapshot(projectRoot, receipt.snapshotId);
    expect(restored.assembledOk).toBe(true);
    expect(restored.restoredFiles.length).toBe(receipt.updatedFiles.length);
    for (const [relPath, original] of beforeByRel.entries()) {
      expect(await readFile(path.join(projectRoot, relPath), "utf8")).toBe(original);
    }
    const step4Restored = await readFile(path.join(projectRoot, "04_关键帧生成/00_图片发片提示词总单.md"), "utf8");
    expect(step4Restored).toContain("@老陈三视图");
    expect(step4Restored).not.toContain("@陈掌柜三视图");

    // 3. 路径穿越防护：非法 snapshotId 与篡改越界 relPath 均必须拒绝且不触及外部文件
    const badIdErr = await restoreSettingRenameSnapshot(projectRoot, "../../outside").catch((e: unknown) => e);
    expect(badIdErr).toBeInstanceOf(SettingRenameError);
    expect((badIdErr as SettingRenameError).code).toBe("invalid-input");

    const evilSnapshotId = "rename-evil-traversal";
    const evilContent = "恶意覆写内容";
    const evilSnapPath = path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename", `${evilSnapshotId}.json`);
    await writeFile(
      evilSnapPath,
      JSON.stringify({
        schemaVersion: 1,
        snapshotId: evilSnapshotId,
        createdAt: new Date().toISOString(),
        entityId: CHR_ID,
        oldName: "老陈",
        newName: "陈掌柜",
        files: [
          {
            relPath: "../../outside-escape.md",
            sha256Before: sha256Of(evilContent),
            sha256After: sha256Of(evilContent),
            contentBefore: evilContent,
          },
        ],
      }),
      "utf8",
    );
    const traversalErr = await restoreSettingRenameSnapshot(projectRoot, evilSnapshotId).catch((e: unknown) => e);
    expect(traversalErr).toBeInstanceOf(SettingRenameError);
    expect((traversalErr as SettingRenameError).code).toBe("invalid-input");
    expect(existsSync(path.resolve(projectRoot, "../../outside-escape.md"))).toBe(false);

    // 4. BLOCKING-1：Windows 大小写/尾点/空白绕过 `.cranefilm/` 与 `.git/` 禁写拦截
    const mediaReviewPath = path.join(projectRoot, ".cranefilm", "media-review.json");
    await mkdir(path.dirname(mediaReviewPath), { recursive: true });
    await writeFile(mediaReviewPath, '{"untouched":true}\n', "utf8");
    for (const bypassRel of [
      ".AVW/media-review.json",
      ".Avw/project.lock",
      ".cranefilm./media-review.json",
      ".cranefilm /media-review.json",
      ".GIT/HEAD",
      "02_世界设定/角色/老陈/00_老陈.md.",
    ]) {
      const bypassSnapId = `rename-bypass-${Math.random().toString(16).slice(2, 8)}`;
      await writeFile(
        path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename", `${bypassSnapId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          snapshotId: bypassSnapId,
          createdAt: new Date().toISOString(),
          entityId: CHR_ID,
          oldName: "老陈",
          newName: "陈掌柜",
          files: [
            {
              relPath: bypassRel,
              sha256Before: sha256Of(evilContent),
              sha256After: sha256Of(evilContent),
              contentBefore: evilContent,
            },
          ],
        }),
        "utf8",
      );
      const bypassErr = await restoreSettingRenameSnapshot(projectRoot, bypassSnapId).catch((e: unknown) => e);
      expect(bypassErr).toBeInstanceOf(SettingRenameError);
      expect((bypassErr as SettingRenameError).code).toBe("invalid-input");
    }
    expect(await readFile(mediaReviewPath, "utf8")).toBe('{"untouched":true}\n');

    // 5. NB-2：snapshot.snapshotId 与请求 safeId 不一致时拒绝恢复
    const mismatchSnapId = "rename-mismatch-file";
    await writeFile(
      path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename", `${mismatchSnapId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        snapshotId: "rename-different-inner-id",
        createdAt: new Date().toISOString(),
        entityId: CHR_ID,
        oldName: "老陈",
        newName: "陈掌柜",
        files: [],
      }),
      "utf8",
    );
    const mismatchErr = await restoreSettingRenameSnapshot(projectRoot, mismatchSnapId).catch((e: unknown) => e);
    expect(mismatchErr).toBeInstanceOf(SettingRenameError);
    expect((mismatchErr as SettingRenameError).code).toBe("snapshot-invalid");

    // 6. BLOCKING-2（漏洞 B 预校验 + 新建文件写盘失败逆序回滚清理）
    const outsideDir = path.join(tmpdir(), `avw-r1b-outside-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await mkdir(outsideDir, { recursive: true });
    extraTempDirs.push(outsideDir);
    const evilJunctionDir = path.join(projectRoot, "evil-junction-dir");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(outsideDir, evilJunctionDir, linkType);
    try {
      const junctionSnapId = "rename-junction-target";
      const newFileRel = "02_世界设定/预校验不应创建.md";
      await writeFile(
        path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename", `${junctionSnapId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          snapshotId: junctionSnapId,
          createdAt: new Date().toISOString(),
          entityId: CHR_ID,
          oldName: "老陈",
          newName: "陈掌柜",
          files: [
            {
              relPath: newFileRel,
              sha256Before: sha256Of("新文件内容"),
              sha256After: sha256Of("新文件内容"),
              contentBefore: "新文件内容",
            },
            {
              relPath: "evil-junction-dir/pwn.md",
              sha256Before: sha256Of(evilContent),
              sha256After: sha256Of(evilContent),
              contentBefore: evilContent,
            },
          ],
        }),
        "utf8",
      );
      const jErr = await restoreSettingRenameSnapshot(projectRoot, junctionSnapId).catch((e: unknown) => e);
      expect(jErr).toBeInstanceOf(SettingRenameError);
      expect((jErr as SettingRenameError).code).toBe("snapshot-invalid");
      // 预校验整批拦截：第 1 个新文件绝不被落盘，项目外目录也绝不被写入
      expect(existsSync(path.join(projectRoot, newFileRel))).toBe(false);
      expect(existsSync(path.join(outsideDir, "pwn.md"))).toBe(false);

      // 写盘中段失败时，已新建的第 1 个文件必须被逆序 unlink 清理，不留残留垃圾文件
      const midFailSnapId = "rename-newfile-midfail";
      const createdThenRemovedRel = "02_世界设定/中途失败应清理.md";
      const existingRolePath = path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md");
      const existingRoleBefore = await readFile(existingRolePath, "utf8");
      await writeFile(
        path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename", `${midFailSnapId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          snapshotId: midFailSnapId,
          createdAt: new Date().toISOString(),
          entityId: CHR_ID,
          oldName: "老陈",
          newName: "陈掌柜",
          files: [
            {
              relPath: createdThenRemovedRel,
              sha256Before: sha256Of("临时新建内容"),
              sha256After: sha256Of("临时新建内容"),
              contentBefore: "临时新建内容",
              existedAfter: false,
            },
            {
              relPath: "02_世界设定/角色/老陈/00_老陈.md",
              sha256Before: sha256Of("不会被写入"),
              sha256After: sha256Of(existingRoleBefore),
              contentBefore: "不会被写入",
            },
          ],
        }),
        "utf8",
      );
      const midFailErr = await restoreSettingRenameSnapshot(projectRoot, midFailSnapId, {
        beforeWriteFile: ({ index }) => {
          if (index === 1) throw new Error("模拟恢复第 2 个文件写入失败");
        },
      }).catch((e: unknown) => e);
      expect(midFailErr).toBeInstanceOf(SettingRenameError);
      expect((midFailErr as SettingRenameError).code).toBe("rename-write-failed");
      expect(existsSync(path.join(projectRoot, createdThenRemovedRel))).toBe(false);
      expect(await readFile(existingRolePath, "utf8")).toBe(existingRoleBefore);
    } finally {
      await rm(evilJunctionDir, { force: true }).catch(() => undefined);
    }

    // 7. BLOCKING-2（漏洞 A：快照父目录 .cranefilm/snapshots/setting-rename 被替换为外部 NTFS Junction）
    const externalSnapDir = path.join(tmpdir(), `avw-r1b-ext-snaps-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await mkdir(externalSnapDir, { recursive: true });
    extraTempDirs.push(externalSnapDir);
    const injectedSnapId = "rename-injected-outside";
    await writeFile(
      path.join(externalSnapDir, `${injectedSnapId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        snapshotId: injectedSnapId,
        createdAt: new Date().toISOString(),
        entityId: CHR_ID,
        oldName: "老陈",
        newName: "陈掌柜",
        files: [
          {
            relPath: "02_世界设定/角色/老陈/00_老陈.md",
            sha256Before: sha256Of("来自项目外快照的篡改内容"),
            sha256After: sha256Of("来自项目外快照的篡改内容"),
            contentBefore: "来自项目外快照的篡改内容",
          },
        ],
      }),
      "utf8",
    );
    const snapParentDir = path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename");
    const roleBeforeInject = await readFile(path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"), "utf8");
    await rm(snapParentDir, { recursive: true, force: true });
    await symlink(externalSnapDir, snapParentDir, linkType);
    try {
      const injectErr = await restoreSettingRenameSnapshot(projectRoot, injectedSnapId).catch((e: unknown) => e);
      expect(injectErr).toBeInstanceOf(SettingRenameError);
      expect((injectErr as SettingRenameError).code).toBe("snapshot-invalid");
      expect(await readFile(path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"), "utf8")).toBe(roleBeforeInject);
    } finally {
      await rm(snapParentDir, { force: true }).catch(() => undefined);
    }

    // 8. CR2 #6: 缺少 existedAfter 字段的旧版快照在目标文件被外部删除后，必须报 rename-conflict 拒绝静默重建
    await mkdir(snapParentDir, { recursive: true });
    const legacySnapId = "rename-legacy-missing-existed-after";
    const deletedRel = "02_世界设定/外部已删除不应重建.md";
    await writeFile(
      path.join(projectRoot, ".cranefilm", "snapshots", "setting-rename", `${legacySnapId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        snapshotId: legacySnapId,
        createdAt: new Date().toISOString(),
        entityId: CHR_ID,
        oldName: "老陈",
        newName: "陈掌柜",
        files: [
          {
            relPath: deletedRel,
            sha256Before: sha256Of("旧内容"),
            sha256After: sha256Of("改名后内容"),
            contentBefore: "旧内容",
          },
        ],
      }),
      "utf8",
    );
    const legacyErr = await restoreSettingRenameSnapshot(projectRoot, legacySnapId).catch((e: unknown) => e);
    expect(legacyErr).toBeInstanceOf(SettingRenameError);
    expect((legacyErr as SettingRenameError).code).toBe("rename-conflict");
    expect(existsSync(path.join(projectRoot, deletedRel))).toBe(false);
  });
});
