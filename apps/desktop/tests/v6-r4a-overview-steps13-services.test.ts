import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { assembleContentTree } from "ai-video-workflow/lib/content-assemble";
import { createProject } from "ai-video-workflow/lib/init";
import { writeMediaRecord } from "ai-video-workflow/lib/media-records";
import { readProjectConfig, setLibtvTargetOverride } from "ai-video-workflow/lib/project-config";
import { pushReviewBatch } from "ai-video-workflow/lib/review-queue";

import { createProjectAt } from "../src/service/project/create-project.js";
import { buildOverviewDashboard } from "../src/service/project/overview-aggregator.js";
import { readProjectConfigView, updateProjectConfig } from "../src/service/project/project-config-service.js";
import { readProjectDocuments } from "../src/service/project/project-documents.js";
import { createProjectSession } from "../src/service/project/session.js";
import { readStep2SettingsWorkspace } from "../src/service/project/setting-entities-service.js";
import { scanStep2SettingsCatalog } from "../src/service/project/setting-rename.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { buildStructureFilePlan } from "../src/service/project/structure-file-plan.js";
import { previewStructureEdit } from "../src/service/project/structure-impact.js";
import { readStructureSnapshot } from "../src/service/project/structure-model.js";
import { createHealthCheckFixture, seedShot } from "./helpers/project-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 4 Line 4A 服务层回归（F-P1-10/11/12/14, F-P2-05/06/07）", () => {
  it("F-P1-12: 自定义 projectName 持久化并在 openProject 保留；setLibtvTargetOverride 不洗掉 projectName", async () => {
    const parentDir = makeTempDir("avw-r4a-name-");
    const targetFolder = path.join(parentDir, "empty-folder");
    mkdirSync(targetFolder, { recursive: true });

    const created = await createProjectAt({
      path: targetFolder,
      projectName: "雨夜茶馆",
      starterMode: "idea",
    });
    expect(created.projectRoot).toBe(targetFolder);

    const parsedConfig = await readProjectConfig(targetFolder);
    expect(parsedConfig.issues).toHaveLength(0);
    expect(parsedConfig.config?.projectName).toBe("雨夜茶馆");

    const session = createProjectSession();
    const opened = await session.openProject(targetFolder);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.data.projectName).toBe("雨夜茶馆");
    }

    await setLibtvTargetOverride(targetFolder, "image", { model: "lib-image-2.6-s" });
    const afterOverride = await readProjectConfig(targetFolder);
    expect(afterOverride.config?.projectName).toBe("雨夜茶馆");
  });

  it("F-P1-12 & F-P2-06: 新建空项目过滤模板假设定，总览 1-3 步与第 7 步不误亮 active", async () => {
    const parentDir = makeTempDir("avw-r4a-empty-");
    const emptyFolder = path.join(parentDir, "fresh-project");
    mkdirSync(emptyFolder, { recursive: true });

    await createProjectAt({ path: emptyFolder, starterMode: "idea" });

    const catalog = await scanStep2SettingsCatalog(emptyFolder);
    expect(catalog.entities).toHaveLength(0);

    const workspace = await readStep2SettingsWorkspace(emptyFolder);
    expect(workspace.entityCount).toBe(0);
    expect(workspace.overviewRelPath).toBe("02_世界设定/00_设定总表.md");
    expect(workspace.propInventory).toBeUndefined();

    const session = createProjectSession();
    expect((await session.openProject(emptyFolder)).ok).toBe(true);
    const dashRes = await buildOverviewDashboard(session);
    expect(dashRes.ok).toBe(true);
    if (dashRes.ok) {
      const stepByKey = new Map(dashRes.data.steps.map((s) => [s.key, s]));
      expect(stepByKey.get("planning")?.status).toBe("idle");
      expect(stepByKey.get("settings")?.status).toBe("idle");
      expect(stepByKey.get("storyboard")?.status).toBe("idle");
      expect(stepByKey.get("publish")?.status).toBe("idle");
      expect(stepByKey.get("publish")?.statusText).toBe("未开始");
    }
  });

  it("F-P1-10: delivery 文档读取指向 06_执行计划/，publish 指向 07_发布物料/", async () => {
    const fixture = await createHealthCheckFixture("avw-r4a-docs");
    tempDirs.push(fixture.tempRoot);
    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const snapshot = session.dataSource!.snapshot;

    const delivery = await readProjectDocuments(snapshot, "delivery");
    expect(delivery.documents.length).toBeGreaterThan(0);
    expect(delivery.documents.every((doc) => doc.relPath.startsWith("06_执行计划/"))).toBe(true);

    const publish = await readProjectDocuments(snapshot, "publish");
    expect(publish.documents.some((doc) => doc.relPath.startsWith("07_发布物料/"))).toBe(true);
  });

  it("F-P1-11 & F-P2-06: 外部审阅队列计入总览待处理与 nextAction；多关键帧全 accepted 才绿灯；导出目录与衔接帧分离", async () => {
    const fixture = await createHealthCheckFixture("avw-r4a-overview");
    tempDirs.push(fixture.tempRoot);
    seedShot(fixture.projectRoot);

    // 给镜头 001 加第 2 个关键帧槽位，验证 D54/D55 必须全槽位 accepted 才亮绿灯
    const sbPath = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const sbRaw = readFileSync(sbPath, "utf8").replace(
      "## 三、视频提示词",
      [
        "#### 关键帧 02",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：推门走进工作室后阳光打在工作台上。",
        "",
        "```text",
        "Medium shot: sunlit wooden workbench inside studio.",
        "```",
        "",
        "## 三、视频提示词",
      ].join("\n"),
    );
    writeFileSync(sbPath, sbRaw, "utf8");
    await assembleContentTree(fixture.projectRoot);

    // 写入关键帧 01 已通过、关键帧 02 未审核（待选），以及一条待重看衔接帧
    const kfDir = path.join(fixture.projectRoot, "04_关键帧生成", "场-001", "镜头组-001", "镜头-001");
    mkdirSync(kfDir, { recursive: true });
    writeFileSync(path.join(kfDir, "镜头-001_关键帧-01_v001_c01.png"), "png-kf1", "utf8");
    writeFileSync(path.join(kfDir, "镜头-001_关键帧-02_v001_c01.png"), "png-kf2", "utf8");

    const kf1Sha = createHash("sha256").update("png-kf1").digest("hex");
    const now = new Date().toISOString();
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-01", mediaDir: "04_关键帧生成/场-001/镜头组-001/镜头-001" },
      displayName: "关键帧 01",
      source: "generated",
      currentSelection: "v001_c01",
      candidates: [{ version: 1, candidate: 1, fileName: "镜头-001_关键帧-01_v001_c01.png", sha256: kf1Sha, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", selected: true }],
      createdAt: now,
      updatedAt: now,
    });
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "keyframe", objectId: "镜头-001", purpose: "关键帧-02", mediaDir: "04_关键帧生成/场-001/镜头组-001/镜头-001" },
      displayName: "关键帧 02",
      source: "generated",
      candidates: [{ version: 1, candidate: 1, fileName: "镜头-001_关键帧-02_v001_c01.png", platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed", selected: false }],
      createdAt: now,
      updatedAt: now,
    });

    // 写入一条需要重看的衔接帧记录与一个 导出/ 成片文件
    const transDir = path.join(fixture.projectRoot, "05_视频生成", "_衔接帧");
    mkdirSync(transDir, { recursive: true });
    writeFileSync(path.join(transDir, "衔接帧-001_衔接帧_v001_c01.png"), "png-trans", "utf8");
    await writeMediaRecord(fixture.projectRoot, {
      identity: { category: "transition", objectId: "衔接帧-001", purpose: "衔接帧", mediaDir: "05_视频生成/_衔接帧" },
      displayName: "场1衔接帧",
      source: "generated",
      candidates: [{ version: 1, candidate: 1, fileName: "衔接帧-001_衔接帧_v001_c01.png", relativePath: "05_视频生成/_衔接帧/衔接帧-001_衔接帧_v001_c01.png", sha256: "0".repeat(64), platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "accepted", selected: true }],
      createdAt: now,
      updatedAt: now,
    });
    const exportDir = path.join(fixture.projectRoot, "导出");
    mkdirSync(exportDir, { recursive: true });
    writeFileSync(path.join(exportDir, "rough-cut.mp4"), "fake-mp4-bytes", "utf8");

    // 推送一条外部审阅批次
    writeFileSync(path.join(fixture.projectRoot, "01_概念策划", "剧本.md"), "# 云上早市\n\n## 第 1 场 早市\n\n林雾推开茶馆木门。\n", "utf8");
    await pushReviewBatch({
      projectRoot: fixture.projectRoot,
      title: "外部润色第1场",
      summary: "外部智能体补充了第1场动作细节",
    });

    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const dashRes = await buildOverviewDashboard(session);
    expect(dashRes.ok).toBe(true);
    if (dashRes.ok) {
      expect(dashRes.data.nextAction.route).toBe("review");
      expect(dashRes.data.todos.some((todo) => todo.id.startsWith("external:") && todo.route === "review")).toBe(true);
      expect(dashRes.data.todos.some((todo) => todo.id.startsWith("sync:transition:") && todo.title.includes("衔接帧"))).toBe(true);
      expect(dashRes.data.todos.some((todo) => todo.id.startsWith("sync:setting:"))).toBe(false);
      const shotNode = dashRes.data.scenes[0]!.shots[0]!;
      expect(shotNode.kf).not.toBe("ok");
      const prodStep = dashRes.data.steps.find((s) => s.key === "production");
      expect(prodStep?.status).toBe("active");
    }
  });

  it("F-P1-14: 切换视频模型到 Seedance 2.5 释放 30s 上限，且保留显式自定义 max_shot_seconds", async () => {
    const fixture = await createHealthCheckFixture("avw-r4a-config");
    tempDirs.push(fixture.tempRoot);
    seedShot(fixture.projectRoot);
    await assembleContentTree(fixture.projectRoot);

    const cfgPath = path.join(fixture.projectRoot, "project.config.yaml");
    const rawCfg = readFileSync(cfgPath, "utf8").replace(
      "video:\n    default: seedance",
      "video:\n    default: seedance\n    max_shot_seconds: 15",
    );
    writeFileSync(
      cfgPath,
      rawCfg.replace("video_model: star-video2.5", "video_model: star-video2.0"),
      "utf8",
    );

    const beforeView = await readProjectConfigView(fixture.projectRoot);
    expect(beforeView.videoModel).toBe("star-video2.0");
    expect(beforeView.maxShotSeconds).toBe(15);

    const updated = await updateProjectConfig(fixture.projectRoot, { videoModel: "star-video2.5" });
    expect(updated.videoModel).toBe("star-video2.5");
    expect(updated.maxShotSeconds).toBe(30);

    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const review = await readStoryboardReview(fixture.projectRoot, session.dataSource!.snapshot);
    expect(review.videoModelLimit?.maxShotSeconds).toBe(30);
    expect(review.scenes[0]!.groups[0]!.shots[0]!.duration.limit).toBe(30);

    // 显式非默认上限（如 8s）切换模型时仍保留
    const customRaw = readFileSync(cfgPath, "utf8").replace(
      "video:\n    default: seedance",
      "video:\n    default: seedance\n    max_shot_seconds: 8",
    );
    writeFileSync(cfgPath, customRaw.replace("video_model: star-video2.5", "video_model: star-video2.0"), "utf8");
    const keepCustom = await updateProjectConfig(fixture.projectRoot, { videoModel: "star-video2.5" });
    expect(keepCustom.maxShotSeconds).toBe(8);
  });

  it("F-P2-05: Step 2 关联镜头展示保留插镜字母后缀（007a -> 第 7a 镜）", async () => {
    const fixture = await createHealthCheckFixture("avw-r4a-007a");
    tempDirs.push(fixture.tempRoot);
    seedShot(fixture.projectRoot);

    const charId = "chr-1234567890abcdef12345678";
    const linwuDir = path.join(fixture.projectRoot, "02_世界设定", "角色", "林雾");
    mkdirSync(linwuDir, { recursive: true });
    writeFileSync(
      path.join(linwuDir, "00_林雾.md"),
      `# 林雾\n- ID：${charId}\n- 核心身份：茶馆店主。\n- 三视图引用：@林雾三视图\n`,
      "utf8",
    );

    const shot007aDir = path.join(fixture.projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-007a");
    mkdirSync(shot007aDir, { recursive: true });
    writeFileSync(
      path.join(shot007aDir, "00_镜头-007a.md"),
      `# 镜头 007a：插镜特写\n\n> 所属场与组：场-001 ｜ 镜头组-001\n> 继承设定：林雾(ref:${charId})\n\n- 目标时长：5秒\n`,
      "utf8",
    );
    writeFileSync(
      path.join(shot007aDir, "分镜-01.md"),
      "# 分镜-01\n\n## 一、本段画面与动作\n\n- 景别与视角：特写。\n- 画面与动作：@林雾三视图 抬眼看门外。\n\n## 二、本段关键帧\n\n#### 关键帧 01\n\n```text\nClose-up portrait.\n```\n\n## 三、视频提示词\n\n```text\n镜头1：特写5秒。\n```\n",
      "utf8",
    );
    await assembleContentTree(fixture.projectRoot);

    const session = createProjectSession();
    expect((await session.openProject(fixture.projectRoot)).ok).toBe(true);
    const workspace = await readStep2SettingsWorkspace(fixture.projectRoot, session.dataSource!.snapshot);
    const linwu = workspace.groups.flatMap((g) => g.entities).find((e) => e.entityId === charId);
    expect(linwu).toBeDefined();
    expect(linwu!.linkedShots.some((s) => s.shotId === "shot-007a" && s.label.includes("第 7a 镜"))).toBe(true);
  });

  it("F-P2-07: single_file_shot 敏捷模式下新增分镜写入 镜头-001.md 内部而不是落到镜头组目录", async () => {
    const parentDir = makeTempDir("avw-r4a-single-");
    await createProject({
      targetRoot: parentDir,
      projectName: "single-shot-proj",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      profile: "agile",
    });
    const projectRoot = path.join(parentDir, "single-shot-proj");
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    writeFileSync(
      cfgPath,
      readFileSync(cfgPath, "utf8").replace("profile: agile", "profile: agile\n  single_file_shot: true"),
      "utf8",
    );
    const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
    const groupDir = path.join(sceneDir, "镜头组-001");
    mkdirSync(groupDir, { recursive: true });
    writeFileSync(path.join(sceneDir, "00_场总览.md"), "# 场 001：茶馆\n", "utf8");
    writeFileSync(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组 001：入店\n", "utf8");
    writeFileSync(
      path.join(groupDir, "镜头-001_推门.md"),
      [
        "# 镜头 001：推门",
        "",
        "- 观看顺序：1",
        "- 目标时长：5秒",
        "",
        "## 一、分镜段落",
        "",
        "### 分镜 01：推开木门",
        "",
        "- **本段摘要**：主角推开木门。",
        "```text",
        "镜头1：近景推开木门，5秒。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );

    const snapshot = await readStructureSnapshot(projectRoot);
    const shotNode = snapshot.nodes.find((n) => n.kind === "shot");
    expect(shotNode).toBeDefined();

    const ops = [{ type: "add" as const, kind: "storyboard" as const, parentId: shotNode!.id, id: randomUUID(), name: "第二段特写" }];
    const preview = await previewStructureEdit(projectRoot, ops);
    const changes = await buildStructureFilePlan(projectRoot, preview, ops, new Map());

    expect(changes.every((c) => !/分镜-\d+\.md$/u.test(c.relPath))).toBe(true);
    const shotChange = changes.find((c) => c.relPath === "03_分镜与镜头/场-001/镜头组-001/镜头-001_推门.md");
    expect(shotChange).toBeDefined();
    expect(shotChange!.after).toContain("### 分镜 01：推开木门");
    expect(shotChange!.after).toContain("### 分镜 02：第二段特写");
  });
});
