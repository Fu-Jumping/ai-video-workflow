import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { findContentBlock, renderManualBlock, replaceContentBlockBody } from "cranefilm/lib/content-tree";
import { parseYaml, stringifyYaml } from "cranefilm/lib/yaml";
import { verifyProject } from "cranefilm/lib/verify";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

import { createRequestHandler, type AccessConfig } from "../src/service/main.js";
import { createCliProjectDataSource } from "../src/service/project/cli-data-source.js";
import { createProjectSession } from "../src/service/project/session.js";
import { adoptReferenceAsSetting } from "../src/service/project/setting-media.js";
import {
  applySettingRename,
  previewSettingRename,
  scanStep2SettingsCatalog,
  SettingRenameError,
} from "../src/service/project/setting-rename.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import {
  resolveDanglingSettingRef,
  saveStoryboard,
  StoryboardEditError,
} from "../src/service/project/storyboard-write.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";

const CHR_ID = "chr-111111111111111111111111";
const STA_ID = "sta-222222222222222222222222";
const SCN_ID = "scn-333333333333333333333333";
const ANG_ID = "ang-444444444444444444444444";
const PROP_ID = "prop-555555555555555555555555";
const PROP_READY_ID = "prop-666666666666666666666666";
const STY_ID = "sty-777777777777777777777777";
const DANGLING_ID = "prop-888888888888888888888888";

const tempDirs: string[] = [];
const fixtures: HealthCheckFixture[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  while (fixtures.length > 0) fixtures.pop()!.cleanup();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function seedFullProject(prefix: string): Promise<string> {
  const fixture = await createHealthCheckFixture(prefix);
  fixtures.push(fixture);
  const projectRoot = fixture.projectRoot;

  await mkdir(path.join(projectRoot, "02_世界设定", "角色", "沈安"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定", "角色", "沈安", "00_沈安.md"),
    [
      "# 沈安",
      `- ID：${CHR_ID}`,
      "- 主角色：是",
      "- 核心身份：旧巷修伞匠",
      "- 三视图引用：@沈安三视图",
      "",
      "### 状态：雨夜斗笠",
      `- ID：${STA_ID}`,
      "- 外观特征：湿透灰斗篷",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定", "场景", "雾夜伞铺"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定", "场景", "雾夜伞铺", "00_雾夜伞铺.md"),
    [
      "# 雾夜伞铺",
      `- ID：${SCN_ID}`,
      "- 需要场景图：是",
      "- 场景图引用：@雾夜伞铺场景图",
      "- 空间位置：石阶尽头木屋",
      "",
      "### 角度：门外仰拍",
      `- ID：${ANG_ID}`,
      "- 构图焦点：招牌灯影",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定", "道具", "怀表"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定", "道具", "怀表", "00_怀表.md"),
    [
      "# 怀表",
      `- ID：${PROP_ID}`,
      "- 需要道具图：是",
      "- 道具图引用：@怀表道具图",
      "- 道具概述：发条磨损的旧铜怀表。",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定", "道具", "红油纸伞"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定", "道具", "红油纸伞", "00_红油纸伞.md"),
    [
      "# 红油纸伞",
      `- ID：${PROP_READY_ID}`,
      "- 道具概述：伞骨刻字油纸伞。",
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(path.join(projectRoot, "02_世界设定", "风格", "冷蓝胶片"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "02_世界设定", "风格", "冷蓝胶片", "00_冷蓝胶片.md"),
    [
      "# 冷蓝胶片",
      `- ID：${STY_ID}`,
      "- 风格基调：潮湿夜色、低饱和青蓝反光。",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(projectRoot, "01_概念策划", "剧本.md"),
    [
      "# 剧本",
      "",
      "## 场 01：伞铺长夜",
      `- [沈安](ref:${CHR_ID}) 在柜台检查 [@怀表](ref:${PROP_ID})，旁边的 @怀表链 与普通怀表盒不动。`,
      `- 第 二 次 提 及 [@怀表](ref:${PROP_ID})。`,
      "",
    ].join("\n"),
    "utf8",
  );

  const shotSummaryRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
  const segRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";

  const shotSummaryPath = path.join(projectRoot, shotSummaryRel);
  const segPath = path.join(projectRoot, segRel);
  const currentShot = await readFile(shotSummaryPath, "utf8");
  const introBody = `[@沈安](ref:${CHR_ID}) 打开 [@怀表](ref:${PROP_ID})，查看 [@红油纸伞](ref:${PROP_READY_ID}) 与 [@旧铜铃](ref:${DANGLING_ID})。`;
  const patchedShot = findContentBlock(currentShot, "整镜介绍") !== null
    ? (replaceContentBlockBody(currentShot, "整镜介绍", introBody) ?? currentShot)
    : `${currentShot.trimEnd()}\n\n${renderManualBlock("整镜介绍", introBody)}\n`;
  await writeFile(shotSummaryPath, patchedShot, "utf8");

  const currentSeg = await readFile(segPath, "utf8");
  const patchedSeg = currentSeg
    .replace(
      "- 画面与动作：主角推开工作室的门，阳光从百叶窗缝隙切进来。",
      `- 画面与动作：[@沈安](ref:${CHR_ID}) 在 [@雾夜伞铺](ref:${SCN_ID}) 拿起 [@怀表](ref:${PROP_ID})，照出 [@冷蓝胶片](ref:${STY_ID}) 质感；再次握紧 [@怀表](ref:${PROP_ID})，旁边的 @怀表链 和普通怀表不该误改；最后放入 [@怀表](ref:${PROP_ID})。`,
    )
    .replace("## 二、本段关键帧", "- 分镜时长：12 秒\n\n## 二、本段关键帧");
  await writeFile(segPath, patchedSeg, "utf8");

  // D64：人工提示词覆写收口到 .cranefilm/shot-overrides.json；04_关键帧生成/00_图片发片提示词总单.md 为自动汇总单
  const overridesPath = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
  await mkdir(path.dirname(overridesPath), { recursive: true });
  await writeFile(
    overridesPath,
    `${JSON.stringify({
      version: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
      shots: {
        "shot-001": {
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "检视怀表",
              manualPrompt: `主体包含 [@怀表](ref:${PROP_ID}) 与 @怀表链。`,
              referenceOrder: [
                {
                  order: 1,
                  source: "project-media",
                  path: "02_世界设定/道具/怀表/怀表_v001_c01.png",
                  title: "@怀表道具图",
                },
              ],
            },
          ],
        },
      },
    }, null, 2)}\n`,
    "utf8",
  );

  await assembleContentTree(projectRoot, { force: true });
  return projectRoot;
}

describe("B3-A 服务端核心能力：6 类设定改名、待生图与悬空引用分离、自检恢复", () => {
  it("6 类设定扫描与按 ref:<id> 安全改名：跳过 avw:auto/未改普通文字、保存 .cranefilm/snapshots 轻快照并刷新自动区块", async () => {
    const projectRoot = await seedFullProject("avw-b3a-rename-");
    const propPng = buildValidMockPngBuffer(12, 12, [190, 140, 40, 255]);
    const adoptedProp = await adoptReferenceAsSetting(projectRoot, {
      kind: "prop",
      stableId: PROP_ID,
      bytesBase64: propPng.toString("base64"),
      fileName: "watch.png",
    });
    expect(adoptedProp.ok).toBe(true);
    if (adoptedProp.ok) {
      expect(adoptedProp.adoptedRelativePath).toMatch(/^02_世界设定\/道具\/怀表\/[^/]+\.png$/u);
      expect(adoptedProp.adoptedRelativePath).not.toContain("_媒体/");
    }

    const catalog = await scanStep2SettingsCatalog(projectRoot);
    const categories = new Set(catalog.entities.map((item) => item.category));
    expect([...categories].sort()).toEqual(["angle", "character", "prop", "scene", "state", "style"]);

    const preview = await previewSettingRename(projectRoot, {
      entityId: PROP_ID,
      newName: "黄铜怀表",
    });
    expect(preview.oldName).toBe("怀表");
    expect(preview.newName).toBe("黄铜怀表");
    expect(preview.dirRename).toEqual({
      fromDirRel: "02_世界设定/道具/怀表",
      toDirRel: "02_世界设定/道具/黄铜怀表",
      fromFileRel: "02_世界设定/道具/怀表/00_怀表.md",
      toFileRel: "02_世界设定/道具/黄铜怀表/00_黄铜怀表.md",
    });
    expect(preview.skippedAutoMatches).toBeGreaterThanOrEqual(1);
    const segFilePreview = preview.files.find((file) => file.relPath.endsWith("分镜-01.md"));
    expect(segFilePreview?.occurrenceCount).toBe(3);
    expect(preview.files.some((file) => file.relPath === "02_世界设定/道具/怀表/00_怀表.md")).toBe(true);
    expect(preview.files.some((file) => file.relPath === "01_概念策划/剧本.md")).toBe(true);
    expect(preview.files.some((file) => file.relPath === ".cranefilm/shot-overrides.json")).toBe(true);
    expect(preview.files.some((file) => file.relPath.startsWith("素材记录/"))).toBe(true);
    expect(preview.files.some((file) => file.relPath === "04_关键帧生成/00_图片发片提示词总单.md")).toBe(false);

    const expectedFingerprints = Object.fromEntries(preview.files.map((file) => [file.relPath, file.beforeSha256]));
    const receipt = await applySettingRename(projectRoot, {
      previewId: preview.previewId,
      expectedFingerprints,
    });
    expect(receipt.assembledOk).toBe(true);
    expect(existsSync(path.join(projectRoot, receipt.snapshotRelPath))).toBe(true);
    expect(receipt.snapshotRelPath.startsWith(".cranefilm/snapshots/setting-rename/")).toBe(true);

    expect(existsSync(path.join(projectRoot, "02_世界设定/道具/怀表"))).toBe(false);
    const propDoc = await readFile(path.join(projectRoot, "02_世界设定/道具/黄铜怀表/00_黄铜怀表.md"), "utf8");
    expect(propDoc).toContain("# 黄铜怀表");
    expect(propDoc).toContain("- 道具图引用：@黄铜怀表道具图");
    expect(propDoc).not.toContain("@怀表道具图");
    expect(propDoc).toContain(`- ID：${PROP_ID}`);

    const mediaRecordEntry = receipt.updatedFiles.find((file) => file.relPath.startsWith("素材记录/"));
    expect(mediaRecordEntry).toBeDefined();
    const mediaRecordText = await readFile(path.join(projectRoot, mediaRecordEntry!.relPath), "utf8");
    expect(mediaRecordText).toContain("02_世界设定/道具/黄铜怀表");
    expect(mediaRecordText).not.toContain("02_世界设定/道具/怀表/");

    const overridesAfter = await readFile(path.join(projectRoot, ".cranefilm/shot-overrides.json"), "utf8");
    expect(overridesAfter).toContain(`[@黄铜怀表](ref:${PROP_ID})`);
    expect(overridesAfter).toContain("@怀表链");
    expect(overridesAfter).toContain("02_世界设定/道具/黄铜怀表/怀表_v001_c01.png");
    expect(overridesAfter).toContain("@黄铜怀表道具图");

    const scriptDoc = await readFile(path.join(projectRoot, "01_概念策划/剧本.md"), "utf8");
    expect(scriptDoc).toContain(`[@黄铜怀表](ref:${PROP_ID})`);
    expect(scriptDoc).toContain("@怀表链");
    expect(scriptDoc).toContain("普通怀表盒");

    const segDoc = await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"), "utf8");
    expect(segDoc.split(`[@黄铜怀表](ref:${PROP_ID})`).length - 1).toBe(3);
    expect(segDoc).toContain("@怀表链");
    expect(segDoc).toContain("普通怀表不该误改");

    const shotDoc = await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"), "utf8");
    expect(shotDoc).toContain(`[@黄铜怀表](ref:${PROP_ID})`);

    // 子级状态改名同样精确定位到 ### 状态：
    const staPreview = await previewSettingRename(projectRoot, { entityId: STA_ID, newName: "暴雨黑披肩" });
    const staReceipt = await applySettingRename(projectRoot, {
      previewId: staPreview.previewId,
      expectedFingerprints: Object.fromEntries(staPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(staReceipt.assembledOk).toBe(true);
    expect(await readFile(path.join(projectRoot, "02_世界设定/角色/沈安/00_沈安.md"), "utf8")).toContain("### 状态：暴雨黑披肩");

    // 角色与场景改名同步重命名目录、主文档及自身 `- 三视图引用：@旧名三视图` / `- 场景图引用：@旧名场景图`，并经 verifyProject 与审阅扫描无断裂
    const chrPreview = await previewSettingRename(projectRoot, { entityId: CHR_ID, newName: "沈默" });
    const chrReceipt = await applySettingRename(projectRoot, {
      previewId: chrPreview.previewId,
      expectedFingerprints: Object.fromEntries(chrPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(chrReceipt.assembledOk).toBe(true);
    expect(existsSync(path.join(projectRoot, "02_世界设定/角色/沈安"))).toBe(false);
    const chrDoc = await readFile(path.join(projectRoot, "02_世界设定/角色/沈默/00_沈默.md"), "utf8");
    expect(chrDoc).toContain("# 沈默");
    expect(chrDoc).toContain("- 三视图引用：@沈默三视图");
    expect(chrDoc).not.toContain("@沈安三视图");
    expect(chrDoc).toContain(`- ID：${CHR_ID}`);
    expect(await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"), "utf8")).toContain(`[@沈默](ref:${CHR_ID})`);

    const scnPreview = await previewSettingRename(projectRoot, { entityId: SCN_ID, newName: "民国伞铺" });
    const scnReceipt = await applySettingRename(projectRoot, {
      previewId: scnPreview.previewId,
      expectedFingerprints: Object.fromEntries(scnPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    });
    expect(scnReceipt.assembledOk).toBe(true);
    expect(existsSync(path.join(projectRoot, "02_世界设定/场景/雾夜伞铺"))).toBe(false);
    const scnDoc = await readFile(path.join(projectRoot, "02_世界设定/场景/民国伞铺/00_民国伞铺.md"), "utf8");
    expect(scnDoc).toContain("# 民国伞铺");
    expect(scnDoc).toContain("- 场景图引用：@民国伞铺场景图");
    expect(scnDoc).not.toContain("@雾夜伞铺场景图");
    expect(scnDoc).toContain(`- ID：${SCN_ID}`);
    expect(await readFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"), "utf8")).toContain(`[@民国伞铺](ref:${SCN_ID})`);

    const verification = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verification.issues.filter((issue) =>
      !issue.message.includes(DANGLING_ID)
      && (issue.code === "missing-character-triview"
        || issue.code === "missing-scene-reference-image"
        || issue.code === "undeclared-reference-asset"
        || issue.code.includes("setting-id")),
    )).toEqual([]);

    const sourceAfterRename = await createCliProjectDataSource(projectRoot);
    const reviewAfterRename = await readStoryboardReview(projectRoot, sourceAfterRename.snapshot);
    const shotRefsAfterRename = reviewAfterRename.scenes[0]!.groups[0]!.shots[0]!.settingReferences;
    expect(shotRefsAfterRename.find((item) => item.entityId === CHR_ID)?.statusKind).toBe("missing-image");
    expect(shotRefsAfterRename.find((item) => item.entityId === SCN_ID)?.statusKind).toBe("missing-image");

    // 预览后外部文件变化时拒绝覆盖并报 rename-conflict
    const conflictPreview = await previewSettingRename(projectRoot, { entityId: STY_ID, newName: "赛博霓虹" });
    await writeFile(path.join(projectRoot, "02_世界设定/风格/冷蓝胶片/00_冷蓝胶片.md"), "# 冷蓝胶片\n外部篡改\n", "utf8");
    const err = await applySettingRename(projectRoot, {
      previewId: conflictPreview.previewId,
      expectedFingerprints: Object.fromEntries(conflictPreview.files.map((f) => [f.relPath, f.beforeSha256])),
    }).catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(SettingRenameError);
    expect((err as SettingRenameError).code).toBe("rename-conflict");
  });

  it("分镜审阅彻底拆分「待生图」与「悬空引用」，并支持三选一修复落盘", async () => {
    const projectRoot = await seedFullProject("avw-b3a-dangling-");
    const pngBytes = buildValidMockPngBuffer(16, 16, [210, 40, 60, 255]);
    const adopted = await adoptReferenceAsSetting(projectRoot, {
      kind: "prop",
      stableId: PROP_READY_ID,
      bytesBase64: pngBytes.toString("base64"),
      fileName: "umbrella.png",
    });
    expect(adopted.ok).toBe(true);
    if (adopted.ok) {
      expect(adopted.creditsUsed).toBe(0);
      expect(adopted.adoptedRelativePath).toMatch(/^02_世界设定\/道具\/红油纸伞\/[^/]+\.png$/u);
      expect(adopted.adoptedRelativePath).not.toContain("_媒体/");
    }

    const source = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, source.snapshot);
    expect(view.step2Documents?.length).toBeGreaterThanOrEqual(4);
    expect(view.videoModelLimit?.maxSeconds).toBeTypeOf("number");
    const shot = view.scenes[0]!.groups[0]!.shots[0]!;

    const byName = new Map(shot.settingReferences.map((ref) => [ref.name, ref]));
    const chrRef = byName.get("沈安");
    expect(chrRef?.statusKind).toBe("missing-image");
    expect(chrRef?.dangling).toBe(false);
    expect(chrRef?.stateLabel).toBe("待生图");
    // 传统 @名称三视图 也要解析出 Step 2 实体身份，界面据此显示行内「×」解绑。
    expect(chrRef?.entityId).toBe(CHR_ID);

    const readyRef = byName.get("红油纸伞");
    expect(readyRef?.statusKind).toBe("ready");
    expect(readyRef?.missingImage).toBe(false);
    expect(readyRef?.dangling).toBe(false);

    const danglingRef = byName.get("旧铜铃");
    expect(danglingRef?.statusKind).toBe("dangling-ref");
    expect(danglingRef?.dangling).toBe(true);
    expect(danglingRef?.stateLabel).toBe("悬空引用");

    // 1. 解除标签保留纯文本 / 2. 去第 2 步新建 / 3. 改绑已有设定 —— 三条修复分支全测
    const createdFix = await resolveDanglingSettingRef(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      danglingRef: DANGLING_ID,
      displayName: "旧铜铃",
      action: "create-setting",
      createCategory: "prop",
      createName: "铜风铃",
    });
    expect(existsSync(path.join(projectRoot, createdFix.snapshotRelPath))).toBe(true);
    expect(createdFix.resolvedEntityId).toMatch(/^prop-[0-9a-f]{24}$/u);
    expect(await readFile(path.join(projectRoot, "02_世界设定/道具/铜风铃/00_铜风铃.md"), "utf8")).toContain("# 铜风铃");
    const fixedRef = createdFix.shot?.settingReferences.find((ref) => ref.entityId === createdFix.resolvedEntityId);
    expect(fixedRef?.statusKind).toBe("missing-image");
    expect(fixedRef?.dangling).toBe(false);

    // 再测试改绑 + 解除标签保留纯文本
    const rebindFix = await resolveDanglingSettingRef(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      danglingRef: createdFix.resolvedEntityId!,
      action: "rebind",
      targetEntityId: PROP_READY_ID,
    });
    expect(rebindFix.resolvedEntityId).toBe(PROP_READY_ID);

    const stripFix = await resolveDanglingSettingRef(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      danglingRef: PROP_ID,
      action: "strip-ref",
    });
    const segAfterStrip = await readFile(path.join(projectRoot, shot.segments[0]!.relPath), "utf8");
    expect(segAfterStrip).not.toContain(`(ref:${PROP_ID})`);
    expect(segAfterStrip).toContain("怀表");
    expect(stripFix.updatedFiles.length).toBeGreaterThanOrEqual(1);
  });

  it("分镜写回：单段超 30s 拦截、文档视图禁止改 avw:auto、self-check-failed 返回新基线并可重试整理恢复", async () => {
    const projectRoot = await seedFullProject("avw-b3a-sb-write-");
    const source = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots[0]!;
    const baseline = {
      summarySha256: shot.summarySha256,
      segments: shot.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
    };

    // 单段超过 30 秒硬限拒绝
    const overErr = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [{ relPath: shot.segments[0]!.relPath, fields: { durationSeconds: 31 } }],
    }).catch((reason: unknown) => reason);
    expect(overErr).toBeInstanceOf(StoryboardEditError);
    expect((overErr as StoryboardEditError).code).toBe("storyboard-duration");

    // 文档视图篡改 avw:auto 标记或自动区块被拦截
    const segPath = path.join(projectRoot, shot.segments[0]!.relPath);
    const segText = await readFile(segPath, "utf8");
    const spoofed = `${segText}\n<!-- avw:auto:start name=伪造 -->\nx\n<!-- avw:auto:end name=伪造 -->\n`;
    const spoofErr = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      documentEdit: { relPath: shot.segments[0]!.relPath, sha256: shot.segments[0]!.sha256, content: spoofed },
    }).catch((reason: unknown) => reason);
    expect(spoofErr).toBeInstanceOf(StoryboardEditError);
    expect((spoofErr as StoryboardEditError).code).toBe("storyboard-protected");

    // 制造一次真实的 self-check-failed：移除已生成的 04_关键帧生成 目录并用同名普通文件占位阻塞写入（dryRun 预检视作缺失文件放行，
    // 真正落盘手工字段后再跑 assembleContentTree 时对 04_关键帧生成/00_图片发片提示词总单.md 报写失败）。
    // 验证第一次保存显式返回 self-check-failed 且无条件带回最新 baseline；清掉阻塞后再调 retrySelfCheck 恢复 success，绝不卡在 storyboard-stale。
    expect(shot.imagePromptFiles.length).toBeGreaterThanOrEqual(1);
    const step4Rel = shot.imagePromptFiles[0]!.split("#")[0]!;
    const step4GroupDir = path.dirname(path.join(projectRoot, step4Rel));
    await rm(step4GroupDir, { recursive: true, force: true });
    await writeFile(step4GroupDir, "阻塞 Step 4 关键帧重建的占位文件", "utf8");

    const saved = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline,
      shot: {},
      segments: [{ relPath: shot.segments[0]!.relPath, fields: { action: `新的分镜动作 [@沈安](ref:${CHR_ID})` } }],
    });
    expect(saved.receipt.status).toBe("self-check-failed");
    expect(saved.receipt.error).toContain(step4Rel);
    expect(saved.baseline.segments[0]!.sha256).not.toBe(baseline.segments[0]!.sha256);

    // 清除 Step 4 阻塞后调用 retrySelfCheck（带新 baseline、空 changes）应直接恢复 success，重建第 4 步关键帧文件
    await rm(step4GroupDir, { force: true });
    const retried = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: saved.baseline,
      shot: {},
      segments: [],
      retrySelfCheck: true,
    });
    expect(retried.receipt.status).toBe("success");
    expect(existsSync(path.join(projectRoot, step4Rel))).toBe(true);
    expect(retried.shot?.segments[0]?.fields.action).toContain("新的分镜动作");
  });

  it("SW-P1-15: 项目配置允许更高 max_shot_seconds 时 saveStoryboard 与 readStoryboardReview 上限对齐", async () => {
    const projectRoot = await seedFullProject("avw-sw-p1-15-");
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const cfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
    const platforms = (cfg.platforms as Record<string, Record<string, unknown>>) ?? {};
    cfg.libtv = { ...((cfg.libtv as Record<string, unknown> | undefined) ?? {}), video_model: "custom-60s-model" };
    cfg.platforms = { ...platforms, video: { ...(platforms.video ?? {}), max_shot_seconds: 60 } };
    await writeFile(cfgPath, `${stringifyYaml(cfg)}\n`, "utf8");

    const source = await createCliProjectDataSource(projectRoot);
    const view = await readStoryboardReview(projectRoot, source.snapshot);
    const shot = view.scenes[0]!.groups[0]!.shots[0]!;
    expect(shot.duration.limit).toBe(60);

    const saved = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: {
        summarySha256: shot.summarySha256,
        segments: shot.segments.map((s) => ({ relPath: s.relPath, sha256: s.sha256 })),
      },
      shot: {},
      segments: [{ relPath: shot.segments[0]!.relPath, fields: { durationSeconds: 45 } }],
    });
    expect(saved.receipt.status).toBe("success");
    const segContent = await readFile(path.join(projectRoot, shot.segments[0]!.relPath), "utf8");
    expect(segContent).toContain("- 分镜时长：45 秒");

    const overErr = await saveStoryboard(projectRoot, source.snapshot, {
      shotId: shot.shotId,
      baseline: saved.baseline,
      shot: {},
      segments: [{ relPath: shot.segments[0]!.relPath, fields: { durationSeconds: 61 } }],
    }).catch((reason: unknown) => reason);
    expect(overErr).toBeInstanceOf(StoryboardEditError);
    expect((overErr as StoryboardEditError).code).toBe("storyboard-duration");
  });

  it("HTTP 路由鉴权与白名单完整接通 /settings/rename-preview|apply 与 /storyboard/resolve-dangling", async () => {
    const projectRoot = await seedFullProject("avw-b3a-http-");
    const token = "token-b3a-http-test";
    const session = createProjectSession();
    const config: AccessConfig = { token, allowedOrigins: [] };
    const server: Server = createServer(((req: unknown, res: unknown) => createRequestHandler(config, session)(req as never, res as never)) as never);
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    cleanups.push(() => new Promise<void>((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.closeAllConnections();
      server.close(() => resolve());
    }));
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const openRes = await fetch(`${base}/api/project/open`, { method: "POST", headers, body: JSON.stringify({ path: projectRoot }) });
    expect(openRes.status).toBe(200);

    const prevRes = await fetch(`${base}/api/project/settings/rename-preview`, {
      method: "POST",
      headers,
      body: JSON.stringify({ entityId: PROP_ID, newName: "黄铜老怀表" }),
    });
    const prevJson = (await prevRes.json()) as { ok: boolean; data: { previewId: string; files: Array<{ relPath: string; beforeSha256: string }> } };
    expect(prevJson.ok).toBe(true);
    expect(prevJson.data.files.length).toBeGreaterThanOrEqual(3);

    const applyRes = await fetch(`${base}/api/project/settings/rename-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        previewId: prevJson.data.previewId,
        expectedFingerprints: Object.fromEntries(prevJson.data.files.map((f) => [f.relPath, f.beforeSha256])),
      }),
    });
    const applyJson = (await applyRes.json()) as { ok: boolean; data: { updatedFiles: unknown[] } };
    expect(applyJson.ok).toBe(true);
    expect(applyJson.data.updatedFiles.length).toBeGreaterThanOrEqual(3);

    const danglingRes = await fetch(`${base}/api/project/storyboard/resolve-dangling`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        shotId: "shot-001",
        danglingRef: DANGLING_ID,
        action: "strip-ref",
      }),
    });
    const danglingJson = (await danglingRes.json()) as { ok: boolean; data: { shot: { settingReferences: Array<{ dangling?: boolean }> } } };
    expect(danglingJson.ok).toBe(true);
    expect(danglingJson.data.shot.settingReferences.some((item) => item.dangling === true)).toBe(false);

    // 切换为只读保护模式：验证 rename-apply、resolve-dangling 与 setting-media/adopt 全部被拦截且不落盘
    const readonlySet = await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ writeMode: "readonly" }),
    });
    expect(readonlySet.status).toBe(200);
    const modeCheck = (await (await fetch(`${base}/api/settings/write-mode`, { headers })).json()) as { data: { mode: string } };
    expect(modeCheck.data.mode).toBe("readonly");

    const prevStyRes = await fetch(`${base}/api/project/settings/rename-preview`, {
      method: "POST",
      headers,
      body: JSON.stringify({ entityId: STY_ID, newName: "只读禁改名" }),
    });
    const prevSty = (await prevStyRes.json()) as { ok: boolean; data: { previewId: string; files: Array<{ relPath: string; beforeSha256: string }> } };
    expect(prevSty.ok).toBe(true);

    const roRenameRes = await fetch(`${base}/api/project/settings/rename-apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        previewId: prevSty.data.previewId,
        expectedFingerprints: Object.fromEntries(prevSty.data.files.map((f) => [f.relPath, f.beforeSha256])),
      }),
    });
    const roRenameJson = (await roRenameRes.json()) as { ok: boolean; error: { code: string } };
    expect(roRenameJson.ok).toBe(false);
    expect(roRenameJson.error.code).toBe("write-mode-readonly");

    const roDanglingRes = await fetch(`${base}/api/project/storyboard/resolve-dangling`, {
      method: "POST",
      headers,
      body: JSON.stringify({ shotId: "shot-001", danglingRef: CHR_ID, action: "strip-ref" }),
    });
    const roDanglingJson = (await roDanglingRes.json()) as { ok: boolean; error: { code: string } };
    expect(roDanglingJson.ok).toBe(false);
    expect(roDanglingJson.error.code).toBe("write-mode-readonly");

    const roAdoptRes = await fetch(`${base}/api/project/setting-media/adopt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "prop",
        stableId: PROP_ID,
        bytesBase64: buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]).toString("base64"),
        fileName: "ro.png",
      }),
    });
    const roAdoptJson = (await roAdoptRes.json()) as { ok: boolean; error: { code: string } };
    expect(roAdoptJson.ok).toBe(false);
    expect(roAdoptJson.error.code).toBe("write-mode-readonly");
    expect(await readFile(path.join(projectRoot, "02_世界设定/风格/冷蓝胶片/00_冷蓝胶片.md"), "utf8")).toContain("# 冷蓝胶片");
  });
});
