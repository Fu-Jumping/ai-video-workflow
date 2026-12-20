// D63/D64 敏捷直出视频与关键帧灵活性改造 —— Wave 1 后端专项测试：
// 覆盖：
// 1. 建项 POST /api/project/create（createProjectInputSchema strict + createProjectAt 透传 workflowProfile/keyframeMode + 未传回退 all）；
// 2. 项目配置 GET/PUT /api/project/config（读写 workflowProfile/keyframeMode、不删已有发片总单与关键帧媒体、基线同步无假 __unpushed__）；
// 3. all 模式下允许删最后一帧、skip 模式下允许补帧、toggleShotKeyframes（多文件 分镜-NN.md 与单文件 00_镜头-NNN.md）；
// 4. D64 下 Step 4 不再维护单关键帧 .md，删帧仅同步源分镜并刷新 00_图片发片提示词总单.md，deletedDerivedRelPaths 为 []，绝不碰媒体目录与 素材记录/；
// 5. buildContentTree + verifyProject 零错误；syncBaselineAfterDesktopWrite 后 listExternalReviewQueue 无假 __unpushed__；
// 6. Step 5 设定图精准自动挂载（不串入其他镜头设定图，styleMode === "reference" 自动挂载 sty- 风格图）；
// 7. 总览 skipped 灯态（不计分母，0 视频时 readyPct === 0）、step4Skipped 与 /api/project/overview 字段、第 3 步 boundSettingPreviews。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { STEP4_PROMPT_SHEET_REL_PATH } from "ai-video-workflow/lib/constants";
import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { buildContentTree } from "ai-video-workflow/lib/content-tree";
import { createProject } from "ai-video-workflow/lib/init";
import {
  deriveProcessMediaDirectory,
  describeMediaFile,
  mediaOutputDirectory,
  writeMediaRecord,
  type MediaIdentity,
} from "ai-video-workflow/lib/media-records";
import { readProjectConfig } from "ai-video-workflow/lib/project-config";
import { initOrReadReviewBaseline } from "ai-video-workflow/lib/review-queue";
import { verifyProject } from "ai-video-workflow/lib/verify";
import { parseYaml, stringifyYaml } from "ai-video-workflow/lib/yaml";

import { createProjectAt, createProjectInputSchema } from "../src/service/project/create-project.js";
import { listExternalReviewQueue } from "../src/service/project/external-review-service.js";
import { filterAssembledTouchedPaths, removeKeyframesFromSourceUnlocked } from "../src/service/project/keyframe-source-sync.js";
import { buildOverviewDashboard } from "../src/service/project/overview-aggregator.js";
import { projectConfigUpdateSchema, readProjectConfigView, updateProjectConfig } from "../src/service/project/project-config-service.js";
import {
  addStep4Keyframe,
  deleteStep4Keyframe,
  readStep4Workspace,
  readStep5Workspace,
  toggleShotKeyframes,
} from "../src/service/project/prompt-workspace.js";
import { createProjectSession } from "../src/service/project/session.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { bindReferenceUsage, importReferenceAsset } from "../src/service/references/library.js";
import { buildValidMockPngBuffer } from "../src/service/tasks/mock-platform.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function seedStandardMultiFileProject(options: {
  keyframeMode?: "all" | "on_demand" | "skip";
  workflowProfile?: "standard" | "agile";
  styleMode?: "text" | "reference";
  withKeyframe?: boolean;
  withMedia?: boolean;
  withSettings?: boolean;
} = {}): Promise<{ projectRoot: string; kfMediaPath?: string; kfRecordPath?: string }> {
  const sandbox = await makeTempDir("avw-d63-multi-");
  const projectRoot = await createProject({
    targetRoot: sandbox,
    projectName: "d63-multi",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "gpt-image-2",
    videoPlatform: "seedance",
    ...(options.workflowProfile ? { profile: options.workflowProfile } : {}),
    ...(options.keyframeMode ? { keyframeMode: options.keyframeMode } : {}),
  });

  if (options.styleMode) {
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const rawCfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
    rawCfg.style_mode = options.styleMode;
    await writeFile(cfgPath, stringifyYaml(rawCfg), "utf8");
  }

  if (options.withSettings) {
    const linWanDir = path.join(projectRoot, "02_世界设定", "角色", "林晚");
    const luChenDir = path.join(projectRoot, "02_世界设定", "角色", "陆沉");
    const alleyDir = path.join(projectRoot, "02_世界设定", "场景", "雨夜巷口");
    await mkdir(linWanDir, { recursive: true });
    await mkdir(luChenDir, { recursive: true });
    await mkdir(alleyDir, { recursive: true });
    await writeFile(
      path.join(linWanDir, "00_林晚.md"),
      [
        "# 林晚",
        "",
        "- ID：chr-000000000000000000000001",
        "- 主角色：是",
        "- 参考图锚点：@林晚三视图",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(luChenDir, "00_陆沉.md"),
      [
        "# 陆沉",
        "",
        "- ID：chr-000000000000000000000002",
        "- 主角色：是",
        "- 参考图锚点：@陆沉三视图",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(alleyDir, "00_雨夜巷口.md"),
      [
        "# 雨夜巷口",
        "",
        "- ID：scn-000000000000000000000001",
        "- 需要场景图：是",
        "- 参考图锚点：@雨夜巷口场景图",
        "",
      ].join("\n"),
      "utf8",
    );
  }

  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜");
  const groupDir = path.join(sceneDir, "镜头组-001_巷口");
  const shot1Dir = path.join(groupDir, "镜头-001_推门");
  const shot2Dir = path.join(groupDir, "镜头-002_回头");
  await mkdir(shot1Dir, { recursive: true });
  await mkdir(shot2Dir, { recursive: true });
  await writeFile(path.join(sceneDir, "00_场总览.md"), "# 场-001：雨夜\n", "utf8");
  await writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：巷口\n", "utf8");

  const withKf = options.withKeyframe !== false;
  await writeFile(
    path.join(shot1Dir, "00_镜头-001.md"),
    [
      "# 镜头-001：推门",
      "",
      "- 目标时长：6秒",
      "",
      "<!-- avw:manual:start name=整镜介绍 -->",
      "林晚推开木门走入雨夜巷口。",
      "<!-- avw:manual:end name=整镜介绍 -->",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(shot1Dir, "分镜-01.md"),
    [
      "# 分镜 01：推门入巷",
      "",
      "## 一、本段正文",
      "",
      "- 景别：中景",
      "- 机位与角度：平视",
      "- 画面与动作：@林晚三视图 推开 @雨夜巷口场景图 中的旧木门。",
      "- 运镜类型：推镜",
      "- 运镜描述：缓慢向前推进",
      "- 声音：雨声与木门吱呀声",
      "- 分镜时长：6 秒",
      "",
      "## 二、本段关键帧",
      "",
      ...(withKf
        ? [
            "#### 关键帧 01",
            "",
            "- 对应分镜：分镜 1",
            "- 关键时刻：推门站定瞬间",
            "",
            "```text",
            "主体与环境参照 @林晚三视图、@雨夜巷口场景图。中景平视，林晚推开旧木门站定在巷口。",
            "避免：画面变形、现代水印。",
            "```",
          ]
        : ["本段没有单独关键帧。"]),
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：中景平视缓慢推进，林晚推开雨夜巷口木门，雨声清晰，无配乐、无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(shot2Dir, "00_镜头-002.md"),
    [
      "# 镜头-002：回头",
      "",
      "- 目标时长：5秒",
      "",
      "<!-- avw:manual:start name=整镜介绍 -->",
      "陆沉在巷尾回头。",
      "<!-- avw:manual:end name=整镜介绍 -->",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(shot2Dir, "分镜-01.md"),
    [
      "# 分镜 01：回头停步",
      "",
      "## 一、本段正文",
      "",
      "- 景别：近景",
      "- 机位与角度：平视",
      "- 画面与动作：@陆沉三视图 在灯下回头停步。",
      "- 运镜类型：固定",
      "- 运镜描述：机位稳定不动",
      "- 声音：雨声滴落",
      "- 分镜时长：5 秒",
      "",
      "## 二、本段关键帧",
      "",
      "本段没有单独关键帧。",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：近景固定机位，陆沉在灯下回头停步，雨声清晰，无配乐、无字幕。",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );

  let kfMediaPath: string | undefined;
  let kfRecordPath: string | undefined;
  if (options.withMedia && withKf) {
    const kfMediaDir = deriveProcessMediaDirectory({
      category: "keyframe",
      sceneDirectory: "场-001_雨夜",
      groupDirectory: "镜头组-001_巷口",
      shotDirectory: "镜头-001_推门",
    });
    const kfIdentity: MediaIdentity = { category: "keyframe", objectId: "shot-001", purpose: "keyframe-01", mediaDir: kfMediaDir };
    const mediaDirRel = mediaOutputDirectory(kfIdentity);
    const fileName = "shot-001-keyframe-01-v1-c1.png";
    kfMediaPath = path.join(projectRoot, mediaDirRel, fileName);
    await mkdir(path.dirname(kfMediaPath), { recursive: true });
    await writeFile(kfMediaPath, buildValidMockPngBuffer(8, 8, [30, 80, 120, 255]));
    const described = await describeMediaFile(kfMediaPath);
    const nowIso = new Date().toISOString();
    kfRecordPath = await writeMediaRecord(projectRoot, {
      identity: kfIdentity,
      displayName: "镜头 001 关键帧 01",
      source: "imported",
      currentSelection: fileName,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName,
          platformStatus: "completed",
          downloadStatus: "downloaded",
          bytes: described!.bytes,
          sha256: described!.sha256,
          reviewStatus: "accepted",
          selected: true,
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  await initOrReadReviewBaseline(projectRoot, { force: true });
  return { projectRoot, ...(kfMediaPath ? { kfMediaPath } : {}), ...(kfRecordPath ? { kfRecordPath } : {}) };
}

async function seedSingleFileShotProject(): Promise<string> {
  const sandbox = await makeTempDir("avw-d63-single-");
  const projectRoot = await createProject({
    targetRoot: sandbox,
    projectName: "d63-single",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "gpt-image-2",
    videoPlatform: "seedance",
    profile: "agile",
    keyframeMode: "on_demand",
  });

  const cfgPath = path.join(projectRoot, "project.config.yaml");
  const cfg = parseYaml(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
  const wf = (cfg.workflow ?? {}) as Record<string, unknown>;
  wf.single_file_shot = true;
  cfg.workflow = wf;
  await writeFile(cfgPath, stringifyYaml(cfg), "utf8");

  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜");
  const groupDir = path.join(sceneDir, "镜头组-001_单文件");
  await mkdir(groupDir, { recursive: true });
  await writeFile(path.join(sceneDir, "00_场总览.md"), "# 场-001：雨夜\n", "utf8");
  await writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：单文件\n", "utf8");
  await writeFile(
    path.join(groupDir, "镜头-001.md"),
    [
      "# 镜头-001：雨巷单文件",
      "",
      "- 目标时长：6秒",
      "",
      "### 分镜 1：推门",
      "",
      "- 景别：中景",
      "- 机位与角度：平视",
      "- 画面与动作：主角推门望向雨夜长街。",
      "- 运镜类型：推镜",
      "- 运镜描述：缓慢前推",
      "- 声音：雨声",
      "- 分镜时长：6 秒",
      "",
      "```text",
      "镜头1：中景平视缓慢前推，主角推门望向雨夜长街，雨声清晰，无配乐、无字幕。",
      "```",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
    ].join("\n"),
    "utf8",
  );

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  await initOrReadReviewBaseline(projectRoot, { force: true });
  return projectRoot;
}

describe("D63 Wave 1：敏捷直出视频与关键帧灵活性后端", () => {
  it("1. 建项 schema strict 校验与 workflowProfile/keyframeMode 透传（含未传回退默认）", async () => {
    expect(createProjectInputSchema.safeParse({ path: "demo", extra: 1 }).success).toBe(false);
    expect(
      createProjectInputSchema.safeParse({
        path: "demo",
        workflowProfile: "standard",
        keyframeMode: "on_demand",
      }).success,
    ).toBe(true);
    expect(projectConfigUpdateSchema.safeParse({ keyframeMode: "invalid" }).success).toBe(false);

    const parent = await makeTempDir("avw-d63-create-");
    const defaultDir = path.join(parent, "legacy-default");
    const agileDir = path.join(parent, "new-default");
    await mkdir(defaultDir, { recursive: true });
    await mkdir(agileDir, { recursive: true });

    await createProjectAt({ path: defaultDir, starterMode: "idea" });
    const defaultCfg = await readProjectConfigView(defaultDir);
    expect(defaultCfg.workflowProfile).toBe("standard");
    expect(defaultCfg.keyframeMode).toBe("all");

    await createProjectAt({
      path: agileDir,
      starterMode: "idea",
      workflowProfile: "standard",
      keyframeMode: "on_demand",
    });
    const rawAgile = await readProjectConfig(agileDir);
    expect(rawAgile.config?.workflow.profile).toBe("standard");
    expect(rawAgile.config?.workflow.keyframe_mode).toBe("on_demand");
    const agileCfg = await readProjectConfigView(agileDir);
    expect(agileCfg.workflowProfile).toBe("standard");
    expect(agileCfg.keyframeMode).toBe("on_demand");
  });

  it("2. 配置切换 workflowProfile / keyframeMode 不删已有发片总单与关键帧媒体且无假 __unpushed__", async () => {
    const { projectRoot, kfMediaPath } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: true,
      withMedia: true,
    });
    const step4Sheet = path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
    expect(existsSync(step4Sheet)).toBe(true);
    expect(await readFile(step4Sheet, "utf8")).toContain("推门站定瞬间");
    expect(kfMediaPath && existsSync(kfMediaPath)).toBe(true);

    const updated = await updateProjectConfig(projectRoot, {
      workflowProfile: "agile",
      keyframeMode: "skip",
    });
    expect(updated.workflowProfile).toBe("agile");
    expect(updated.keyframeMode).toBe("skip");
    expect(existsSync(step4Sheet)).toBe(true);
    expect(await readFile(step4Sheet, "utf8")).toContain("推门站定瞬间");
    expect(kfMediaPath && existsSync(kfMediaPath)).toBe(true);

    const reviewQueue = await listExternalReviewQueue(projectRoot, { includeChecks: false });
    expect(reviewQueue.pendingBatches.filter((b) => b.batchId === "__unpushed__")).toHaveLength(0);
  });

  it("3. all 模式可删最后一帧，刷新发片总单并保留就近媒体与 素材记录/，底稿同步且 0 假 __unpushed__", async () => {
    const { projectRoot, kfMediaPath, kfRecordPath } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: true,
      withMedia: true,
    });
    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_巷口", "镜头-001_推门", "分镜-01.md");
    const step4Sheet = path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
    expect(await readFile(step4Sheet, "utf8")).toContain("推门站定瞬间");

    const afterDelete = await deleteStep4Keyframe(projectRoot, { shotId: "shot-001", keyframeId: "keyframe-01" });
    expect(afterDelete.keyframes).toHaveLength(0);
    expect(afterDelete.keyframeSkipped).toBe(true);

    const sbText = await readFile(sbPath, "utf8");
    expect(sbText).not.toContain("#### 关键帧 01");
    expect(sbText).toContain("本段没有单独关键帧。");
    expect(existsSync(step4Sheet)).toBe(true);
    expect(await readFile(step4Sheet, "utf8")).not.toContain("推门站定瞬间");
    expect(existsSync(path.join(projectRoot, "04_关键帧生成", "场-001_雨夜", "镜头组-001_巷口", "镜头-001-关键帧-01.md"))).toBe(false);
    expect(kfMediaPath && existsSync(kfMediaPath)).toBe(true);
    expect(kfRecordPath && existsSync(kfRecordPath)).toBe(true);

    const tree = await buildContentTree(projectRoot);
    expect(tree.issues.filter((i) => i.code !== "content-tree-pending")).toEqual([]);
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", strict: false });
    expect(verified.issues.filter((i) => i.code === "invalid-keyframe-mapping" || i.code === "content-summary-stale")).toEqual([]);

    const ws5 = await readStep5Workspace(projectRoot);
    const shot1 = ws5.shots.find((s) => s.shotId === "shot-001")!;
    expect(shot1.keyframeSkipped).toBe(true);
    expect(shot1.keyframeGate.passed).toBe(true);

    const reviewQueue = await listExternalReviewQueue(projectRoot, { includeChecks: false });
    expect(reviewQueue.pendingBatches.filter((b) => b.batchId === "__unpushed__")).toHaveLength(0);
  });

  it("4. skip 模式允许单镜补帧并写回底稿，toggleShotKeyframes 覆盖 skip/enable 且刷新发片总单（不生成单帧 .md）", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "agile",
      keyframeMode: "skip",
      withKeyframe: false,
    });
    const added = await addStep4Keyframe(projectRoot, {
      shotId: "shot-001",
      segmentNumber: 1,
      moment: "门缝透光定格",
    });
    expect(added.keyframes.map((k) => k.id)).toEqual(["keyframe-01"]);
    expect(added.keyframeSkipped).toBe(false);

    const sbPath = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_巷口", "镜头-001_推门", "分镜-01.md");
    const sbAfterAdd = await readFile(sbPath, "utf8");
    expect(sbAfterAdd).toContain("#### 关键帧 01");
    expect(sbAfterAdd).toContain("门缝透光定格");
    expect(sbAfterAdd).not.toContain("本段没有单独关键帧。");

    const step4Sheet = path.join(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
    expect(await readFile(step4Sheet, "utf8")).toContain("门缝透光定格");
    expect(await readdir(path.join(projectRoot, "04_关键帧生成"))).toEqual(["00_图片发片提示词总单.md"]);

    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", strict: false });
    expect(verified.issues.filter((i) => i.code === "invalid-keyframe-mapping" || i.code === "content-summary-stale")).toEqual([]);

    const skipped = await toggleShotKeyframes(projectRoot, { shotId: "shot-001", action: "skip" });
    expect(skipped.keyframes).toHaveLength(0);
    expect(skipped.keyframeSkipped).toBe(true);
    expect(await readFile(step4Sheet, "utf8")).not.toContain("门缝透光定格");

    const reEnabled = await toggleShotKeyframes(projectRoot, {
      shotId: "shot-001",
      action: "enable",
      segmentNumber: 1,
      moment: "重新启用定格",
    });
    expect(reEnabled.keyframes.map((k) => k.id)).toEqual(["keyframe-01"]);
    expect(reEnabled.keyframeSkipped).toBe(false);
    expect(await readFile(step4Sheet, "utf8")).toContain("重新启用定格");
  });

  it("5. 单文件镜头 镜头-001.md 新增/删除关键帧且保持视频提示词代码块完整", async () => {
    const projectRoot = await seedSingleFileShotProject();
    const shotPath = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_单文件", "镜头-001.md");

    const added = await addStep4Keyframe(projectRoot, {
      shotId: "shot-001",
      segmentNumber: 1,
      moment: "推门一瞬",
    });
    expect(added.keyframes.map((k) => k.id)).toEqual(["keyframe-01"]);

    const afterAddText = await readFile(shotPath, "utf8");
    expect(afterAddText).toContain("#### 关键帧 01");
    expect(afterAddText.indexOf("#### 关键帧 01")).toBeLessThan(afterAddText.indexOf("镜头1：中景平视缓慢前推"));

    const treeAfterAdd = await buildContentTree(projectRoot);
    const shotAfterAdd = treeAfterAdd.shots.find((s) => s.shotId === "shot-001")!;
    expect(shotAfterAdd.storyboards[0]!.document.keyframes).toHaveLength(1);
    expect(shotAfterAdd.storyboards[0]!.document.videoPromptSegment).toContain("镜头1：中景平视缓慢前推");

    const deleted = await deleteStep4Keyframe(projectRoot, { shotId: "shot-001", keyframeId: "keyframe-01" });
    expect(deleted.keyframes).toHaveLength(0);
    expect(deleted.keyframeSkipped).toBe(true);

    const treeAfterDelete = await buildContentTree(projectRoot);
    const shotAfterDelete = treeAfterDelete.shots.find((s) => s.shotId === "shot-001")!;
    expect(shotAfterDelete.storyboards[0]!.document.keyframes).toHaveLength(0);
    expect(shotAfterDelete.storyboards[0]!.document.videoPromptSegment).toContain("镜头1：中景平视缓慢前推");
  });

  it("6. D64 removeKeyframesFromSourceUnlocked 返回 deletedDerivedRelPaths: [] 并刷新发片总单且保留媒体与素材记录", async () => {
    const { projectRoot, kfMediaPath, kfRecordPath } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: true,
      withMedia: true,
    });
    const tree = await buildContentTree(projectRoot);
    const shot1 = tree.shots.find((s) => s.shotId === "shot-001")!;

    const noopRes = await removeKeyframesFromSourceUnlocked({
      projectRoot,
      shot: shot1,
      keyframeIds: ["invalid-id"],
    });
    expect(noopRes).toEqual({
      modifiedSourceRelPaths: [],
      deletedDerivedRelPaths: [],
      assembledChangedRelPaths: [],
      touchedRelPaths: [],
    });

    const res = await removeKeyframesFromSourceUnlocked({
      projectRoot,
      shot: shot1,
      keyframeIds: ["keyframe-01"],
    });
    expect(res.deletedDerivedRelPaths).toEqual([]);
    expect(res.modifiedSourceRelPaths).toEqual([
      "03_分镜与镜头/场-001_雨夜/镜头组-001_巷口/镜头-001_推门/分镜-01.md",
    ]);
    expect(res.assembledChangedRelPaths).toContain(STEP4_PROMPT_SHEET_REL_PATH);
    expect(kfMediaPath && existsSync(kfMediaPath)).toBe(true);
    expect(kfRecordPath && existsSync(kfRecordPath)).toBe(true);
  });

  it("7. Step 5 设定图精准自动挂载不串图，styleMode=reference 时附带 sty- 风格图", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "agile",
      keyframeMode: "on_demand",
      styleMode: "reference",
      withKeyframe: false,
      withSettings: true,
    });
    const imgDir = await makeTempDir("avw-d63-refsrc-");
    const linWanPng = path.join(imgDir, "林晚三视图.png");
    const luChenPng = path.join(imgDir, "陆沉三视图.png");
    const stylePng = path.join(imgDir, "胶片夜景风格.png");
    await writeFile(linWanPng, buildValidMockPngBuffer(8, 8, [10, 20, 30, 255]));
    await writeFile(luChenPng, buildValidMockPngBuffer(8, 8, [40, 50, 60, 255]));
    await writeFile(stylePng, buildValidMockPngBuffer(8, 8, [70, 80, 90, 255]));

    const nowIso = new Date().toISOString();
    const lwRes = await importReferenceAsset(projectRoot, {
      sourceFilePath: linWanPng,
      fileName: "林晚三视图.png",
      origin: "external",
      sourceNote: "林晚定妆",
      intent: "character",
    });
    expect(lwRes.ok).toBe(true);
    if (lwRes.ok) {
      await bindReferenceUsage(projectRoot, lwRes.item.id, {
        targetType: "setting",
        targetId: "base:chr-linwan",
        mountedSha256: lwRes.item.sha256,
        boundAt: nowIso,
      });
    }
    const lcRes = await importReferenceAsset(projectRoot, {
      sourceFilePath: luChenPng,
      fileName: "陆沉三视图.png",
      origin: "external",
      sourceNote: "陆沉定妆",
      intent: "character",
    });
    expect(lcRes.ok).toBe(true);
    if (lcRes.ok) {
      await bindReferenceUsage(projectRoot, lcRes.item.id, {
        targetType: "setting",
        targetId: "base:chr-luchen",
        mountedSha256: lcRes.item.sha256,
        boundAt: nowIso,
      });
    }
    const stRes = await importReferenceAsset(projectRoot, {
      sourceFilePath: stylePng,
      fileName: "胶片夜景风格.png",
      origin: "external",
      sourceNote: "全片风格",
      intent: "color_style",
    });
    expect(stRes.ok).toBe(true);
    if (stRes.ok) {
      await bindReferenceUsage(projectRoot, stRes.item.id, {
        targetType: "setting",
        targetId: "style:sty-film",
        mountedSha256: stRes.item.sha256,
        boundAt: nowIso,
      });
    }

    const ws5 = await readStep5Workspace(projectRoot);
    const shot1 = ws5.shots.find((s) => s.shotId === "shot-001")!;
    const shot2 = ws5.shots.find((s) => s.shotId === "shot-002")!;
    const shot1Titles = shot1.referenceOrder.map((r) => r.title);
    const shot2Titles = shot2.referenceOrder.map((r) => r.title);

    expect(shot1Titles.some((t) => t.includes("林晚"))).toBe(true);
    expect(shot1Titles.some((t) => t.includes("陆沉"))).toBe(false);
    expect(shot1Titles.some((t) => t.includes("胶片夜景风格"))).toBe(true);

    expect(shot2Titles.some((t) => t.includes("陆沉"))).toBe(true);
    expect(shot2Titles.some((t) => t.includes("林晚"))).toBe(false);
    expect(shot2Titles.some((t) => t.includes("胶片夜景风格"))).toBe(true);
  });

  it("8. 总览 skipped 灯态不计分母（0 视频 readyPct === 0）、overview 透传 step4Skipped 与第 3 步 boundSettingPreviews", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "agile",
      keyframeMode: "skip",
      withKeyframe: false,
      withSettings: true,
    });
    const session = createProjectSession();
    try {
      const opened = await session.openProject(projectRoot);
      expect(opened.ok).toBe(true);

      const ov = await session.overview();
      expect(ov.ok).toBe(true);
      if (ov.ok) {
        expect(ov.data.workflowProfile).toBe("agile");
        expect(ov.data.keyframeMode).toBe("skip");
        expect(ov.data.step4Skipped).toBe(true);
      }

      const dash = await buildOverviewDashboard(session);
      expect(dash.ok).toBe(true);
      if (dash.ok) {
        const scene = dash.data.scenes[0]!;
        expect(scene.readyUnits).toBe(0);
        expect(scene.totalUnits).toBe(2);
        expect(scene.readyPct).toBe(0);
        expect(scene.shots.every((s) => s.kf === "skipped")).toBe(true);
        const step4Node = dash.data.steps.find((s) => s.key === "images")!;
        expect(step4Node.status).toBe("skipped");
        expect(step4Node.statusText).toBe("已跳过");
        expect(dash.data.nextAction.route).not.toBe("images");
      }

      const sb = await readStoryboardReview(projectRoot, session.dataSource!.snapshot);
      const shot1 = sb.scenes[0]!.groups[0]!.shots.find((s) => s.shotId === "shot-001")!;
      expect(shot1.keyframeSkipped).toBe(true);
      expect(shot1.boundSettingPreviews.length).toBeGreaterThan(0);
      expect(shot1.boundSettingPreviews.some((p) => p.title.includes("林晚"))).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("9. [P1 #1] 历史已通过关键帧候选图存在但本镜跳过或 skip 模式时，总览仍标 skipped 且 0 视频 readyPct === 0", async () => {
    const { projectRoot, kfMediaPath } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: true,
      withMedia: true,
    });
    expect(kfMediaPath && existsSync(kfMediaPath)).toBe(true);

    // 删掉 shot-001 最后一帧后，历史已通过关键帧仍保留在 _媒体/，但本镜已跳过关键帧；
    // shot-002 在 all 模式下尚未跳过仍计入 1 槽位（0/1），整场 0 视频 readyPct === 0
    const afterDelete = await deleteStep4Keyframe(projectRoot, { shotId: "shot-001", keyframeId: "keyframe-01" });
    expect(afterDelete.keyframeSkipped).toBe(true);
    expect(kfMediaPath && existsSync(kfMediaPath)).toBe(true);

    const session = createProjectSession();
    try {
      const opened = await session.openProject(projectRoot);
      expect(opened.ok).toBe(true);
      const dash = await buildOverviewDashboard(session);
      expect(dash.ok).toBe(true);
      if (dash.ok) {
        const scene = dash.data.scenes[0]!;
        const shot1 = scene.shots.find((s) => s.shotId === "shot-001")!;
        expect(shot1.kf).toBe("skipped");
        expect(dash.data.keyframes).toEqual({ ready: 0, total: 1 });
        expect(scene.readyUnits).toBe(0);
        expect(scene.readyPct).toBe(0);
      }
    } finally {
      await session.close();
    }

    // 把 shot-002 也显式跳过后，all 模式下全片 0 槽位且 Step 4 节点为 skipped
    await toggleShotKeyframes(projectRoot, { shotId: "shot-002", action: "skip" });
    const sessionAllSkipped = createProjectSession();
    try {
      const opened = await sessionAllSkipped.openProject(projectRoot);
      expect(opened.ok).toBe(true);
      const dashAllSkipped = await buildOverviewDashboard(sessionAllSkipped);
      expect(dashAllSkipped.ok).toBe(true);
      if (dashAllSkipped.ok) {
        const scene = dashAllSkipped.data.scenes[0]!;
        expect(scene.shots.every((s) => s.kf === "skipped")).toBe(true);
        expect(dashAllSkipped.data.keyframes).toEqual({ ready: 0, total: 0 });
        expect(scene.readyUnits).toBe(0);
        expect(scene.readyPct).toBe(0);
        const step4Node = dashAllSkipped.data.steps.find((s) => s.key === "images")!;
        expect(step4Node.status).toBe("skipped");
        expect(step4Node.statusText).toBe("已跳过");
      }
    } finally {
      await sessionAllSkipped.close();
    }

    // skip 模式且存在历史已通过关键帧图（即便无 shot-overrides skipKeyframes 标记）亦须保持 skipped
    await updateProjectConfig(projectRoot, { workflowProfile: "agile", keyframeMode: "skip" });
    await rm(path.join(projectRoot, ".avw", "shot-overrides.json"), { force: true });
    const sessionSkip = createProjectSession();
    try {
      const opened = await sessionSkip.openProject(projectRoot);
      expect(opened.ok).toBe(true);
      const dashSkip = await buildOverviewDashboard(sessionSkip);
      expect(dashSkip.ok).toBe(true);
      if (dashSkip.ok) {
        const scene = dashSkip.data.scenes[0]!;
        expect(scene.shots.every((s) => s.kf === "skipped")).toBe(true);
        expect(dashSkip.data.keyframes).toEqual({ ready: 0, total: 0 });
        expect(scene.readyPct).toBe(0);
        expect(dashSkip.data.steps.find((s) => s.key === "images")?.status).toBe("skipped");
      }
    } finally {
      await sessionSkip.close();
    }
  });

  it("10. [P1 #2] D64 removeKeyframesFromSourceUnlocked 不触碰 04_关键帧生成 下的符号链接/项目外文件且 deletedDerivedRelPaths 为 []", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: true,
      withMedia: false,
    });
    const outsideDir = await makeTempDir("avw-d64-outside-");
    const outsideFile = path.join(outsideDir, "escape.md");
    await writeFile(outsideFile, "outside", "utf8");
    const shotMediaDir = path.join(projectRoot, "04_关键帧生成", "场-001_雨夜", "镜头组-001_巷口", "镜头-001_推门");
    await mkdir(shotMediaDir, { recursive: true });
    const keepPng = path.join(shotMediaDir, "keep.png");
    await writeFile(keepPng, buildValidMockPngBuffer(4, 4, [10, 20, 30, 255]));
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(outsideDir, path.join(projectRoot, "04_关键帧生成", "场-001_雨夜", "链接组"), linkType);

    const tree = await buildContentTree(projectRoot);
    const shot1 = tree.shots.find((s) => s.shotId === "shot-001")!;
    const res = await removeKeyframesFromSourceUnlocked({
      projectRoot,
      shot: shot1,
      keyframeIds: ["keyframe-01"],
    });
    expect(res.deletedDerivedRelPaths).toEqual([]);
    expect(existsSync(outsideFile)).toBe(true);
    expect(existsSync(keepPng)).toBe(true);
  });

  it("11. [P1 #3] 分镜底稿补回关键帧但残留 skipKeyframes: true 时，第 5 步仍严格拦截未审关键帧", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: true,
      withMedia: false,
    });
    const overridesPath = path.join(projectRoot, ".avw", "shot-overrides.json");
    await mkdir(path.dirname(overridesPath), { recursive: true });
    await writeFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          shots: {
            "shot-001": {
              activeKeyframeId: "keyframe-01",
              skipKeyframes: true,
              keyframes: [],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const ws5 = await readStep5Workspace(projectRoot);
    const shot1 = ws5.shots.find((s) => s.shotId === "shot-001")!;
    expect(shot1.keyframeSkipped).toBe(false);
    expect(shot1.keyframeGate.passed).toBe(false);
    expect(shot1.keyframeGate.unreviewedKeyframeIds).toEqual(["keyframe-01"]);
  });

  it("12. [P2 #5] Step 5 中文 @ 分隔符归一化支持单字名与带分隔符全名，并防止林舟误挂林舟_雨夜", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "agile",
      keyframeMode: "on_demand",
      withKeyframe: false,
      withSettings: true,
    });
    // 重写两个镜头的分镜引用：shot-001 用 @岚三视图 + @老街清晨场景图，shot-002 用 @林舟三视图
    const sb1Path = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_巷口", "镜头-001_推门", "分镜-01.md");
    const sb2Path = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_巷口", "镜头-002_回头", "分镜-01.md");
    await writeFile(
      sb1Path,
      (await readFile(sb1Path, "utf8")).replace("@林晚三视图 推开 @雨夜巷口场景图", "@岚三视图 走过 @老街清晨场景图"),
      "utf8",
    );
    await writeFile(
      sb2Path,
      (await readFile(sb2Path, "utf8")).replace("@陆沉三视图", "@林舟三视图"),
      "utf8",
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const imgDir = await makeTempDir("avw-d63-compact-");
    const assets = [
      { fileName: "岚_三视图.png", targetId: "base:chr-lan", color: [11, 22, 33, 255] as [number, number, number, number] },
      { fileName: "老街_清晨_场景图.png", targetId: "base:scn-oldstreet", color: [44, 55, 66, 255] as [number, number, number, number] },
      { fileName: "林舟_雨夜_三视图.png", targetId: "base:chr-linzhou-rain", color: [77, 88, 99, 255] as [number, number, number, number] },
      { fileName: "森林_清晨_场景图.png", targetId: "base:scn-forest-morning", color: [120, 130, 140, 255] as [number, number, number, number] },
    ];
    const nowIso = new Date().toISOString();
    for (const entry of assets) {
      const srcPath = path.join(imgDir, entry.fileName);
      await writeFile(srcPath, buildValidMockPngBuffer(8, 8, entry.color));
      const imported = await importReferenceAsset(projectRoot, {
        sourceFilePath: srcPath,
        fileName: entry.fileName,
        origin: "external",
        sourceNote: entry.fileName,
        intent: "character",
      });
      expect(imported.ok).toBe(true);
      if (imported.ok) {
        await bindReferenceUsage(projectRoot, imported.item.id, {
          targetType: "setting",
          targetId: entry.targetId,
          mountedSha256: imported.item.sha256,
          boundAt: nowIso,
        });
      }
    }

    const ws5 = await readStep5Workspace(projectRoot);
    const shot1Titles = ws5.shots.find((s) => s.shotId === "shot-001")!.referenceOrder.map((r) => r.title);
    const shot2Titles = ws5.shots.find((s) => s.shotId === "shot-002")!.referenceOrder.map((r) => r.title);

    expect(shot1Titles).toContain("岚_三视图.png");
    expect(shot1Titles).toContain("老街_清晨_场景图.png");
    expect(shot1Titles).not.toContain("森林_清晨_场景图.png");
    expect(shot1Titles).not.toContain("林舟_雨夜_三视图.png");

    expect(shot2Titles).not.toContain("林舟_雨夜_三视图.png");
    expect(shot2Titles).not.toContain("岚_三视图.png");
  });

  it("13. [P2 #6] read-model 在 all 模式 0 显式关键帧且未全部显式跳过时 step4Skipped === false", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "standard",
      keyframeMode: "all",
      withKeyframe: false,
    });
    const session = createProjectSession();
    try {
      const opened = await session.openProject(projectRoot);
      expect(opened.ok).toBe(true);
      const ov = await session.overview();
      expect(ov.ok).toBe(true);
      if (ov.ok) {
        expect(ov.data.step4Skipped).toBe(false);
      }
    } finally {
      await session.close();
    }

    // 全部镜头均显式跳过后，step4Skipped 变为 true
    const overridesPath = path.join(projectRoot, ".avw", "shot-overrides.json");
    await mkdir(path.dirname(overridesPath), { recursive: true });
    await writeFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          shots: {
            "shot-001": { skipKeyframes: true, keyframes: [] },
            "shot-002": { skipKeyframes: true, keyframes: [] },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const sessionAllSkipped = createProjectSession();
    try {
      const opened = await sessionAllSkipped.openProject(projectRoot);
      expect(opened.ok).toBe(true);
      const ov = await sessionAllSkipped.overview();
      expect(ov.ok).toBe(true);
      if (ov.ok) {
        expect(ov.data.step4Skipped).toBe(true);
      }
    } finally {
      await sessionAllSkipped.close();
    }
  });

  it("14. [P2 #9] filterAssembledTouchedPaths 剔除 writeFailures 与 manual-drift，不将未成功写入文件推进基线", () => {
    const filtered = filterAssembledTouchedPaths({
      modifiedSourceRelPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"],
      deletedDerivedRelPaths: [],
      assembleResult: {
        changes: [
          { relPath: "05_视频生成/00_视频发片提示词总单.md", kind: "update", blocks: ["（整份文件）"] },
          { relPath: "04_关键帧生成/00_图片发片提示词总单.md", kind: "update", blocks: ["（整份文件）"] },
          { relPath: "03_分镜与镜头/00_镜头总表.md", kind: "update", blocks: ["（整份文件）"] },
        ],
        issues: [
          { code: "content-summary-manual-drift", message: "手工改过", path: "03_分镜与镜头/00_镜头总表.md" },
        ],
        writeFailures: [
          { relPath: "04_关键帧生成/00_图片发片提示词总单.md", message: "EPERM" },
        ],
      },
    });
    expect(filtered.assembledChangedRelPaths).toEqual(["05_视频生成/00_视频发片提示词总单.md"]);
    expect(filtered.touchedRelPaths).toEqual([
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
      "05_视频生成/00_视频发片提示词总单.md",
    ]);
    expect(filtered.writeFailures).toEqual([
      { relPath: "04_关键帧生成/00_图片发片提示词总单.md", message: "EPERM" },
    ]);
  });

  it("15. [收口] Step 5 unlinkedRefs 严格走 compactSettingKey 等值匹配，不再因宽松子串误判已绑定", async () => {
    const { projectRoot } = await seedStandardMultiFileProject({
      workflowProfile: "agile",
      keyframeMode: "on_demand",
      withKeyframe: false,
      withSettings: true,
    });
    const sb1Path = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_巷口", "镜头-001_推门", "分镜-01.md");
    const sb2Path = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜", "镜头组-001_巷口", "镜头-002_回头", "分镜-01.md");
    await writeFile(
      sb1Path,
      (await readFile(sb1Path, "utf8")).replace(
        "@林晚三视图 推开 @雨夜巷口场景图",
        "@林舟三视图 与 @林舟_雨夜三视图 同框出现",
      ),
      "utf8",
    );
    await writeFile(
      sb2Path,
      (await readFile(sb2Path, "utf8")).replace("@陆沉三视图", "@岚三视图 与 @岚桥场景图"),
      "utf8",
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const imgDir = await makeTempDir("avw-d63-unlinked-");
    const nowIso = new Date().toISOString();
    const assets = [
      { fileName: "林舟_雨夜_三视图.png", targetId: "base:chr-linzhou-rain", color: [20, 40, 60, 255] as [number, number, number, number] },
      { fileName: "岚.png", targetId: "base:chr-lan", color: [80, 90, 100, 255] as [number, number, number, number] },
    ];
    for (const entry of assets) {
      const srcPath = path.join(imgDir, entry.fileName);
      await writeFile(srcPath, buildValidMockPngBuffer(8, 8, entry.color));
      const imported = await importReferenceAsset(projectRoot, {
        sourceFilePath: srcPath,
        fileName: entry.fileName,
        origin: "external",
        sourceNote: entry.fileName,
        intent: "character",
      });
      expect(imported.ok).toBe(true);
      if (imported.ok) {
        await bindReferenceUsage(projectRoot, imported.item.id, {
          targetType: "setting",
          targetId: entry.targetId,
          mountedSha256: imported.item.sha256,
          boundAt: nowIso,
        });
      }
    }

    const ws5 = await readStep5Workspace(projectRoot);
    const shot1 = ws5.shots.find((s) => s.shotId === "shot-001")!;
    const shot2 = ws5.shots.find((s) => s.shotId === "shot-002")!;
    expect(shot1.unlinkedRefs.map((r) => r.token)).toContain("@林舟三视图");
    expect(shot1.unlinkedRefs.map((r) => r.token)).not.toContain("@林舟_雨夜三视图");
    expect(shot2.unlinkedRefs.map((r) => r.token)).toContain("@岚桥场景图");
    expect(shot2.unlinkedRefs.map((r) => r.token)).not.toContain("@岚三视图");
  });
});
