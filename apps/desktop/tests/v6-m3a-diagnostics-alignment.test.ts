import { mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createProject } from "ai-video-workflow/lib/init";

import { buildOverviewDashboard } from "../src/service/project/overview-aggregator.js";
import { readProjectDocuments } from "../src/service/project/project-documents.js";
import { addStep4Keyframe, readStep4Workspace, readStep5Workspace } from "../src/service/project/prompt-workspace.js";
import { createProjectSession } from "../src/service/project/session.js";
import { readStep2SettingsWorkspace } from "../src/service/project/setting-entities-service.js";
import { readStoryboardReview } from "../src/service/project/storyboard-review.js";
import { parseDecisionLogChecklist } from "../src/ui/lib/steps13-client.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function makeProjectRoot(prefix = "avw-v6-m3a-"): Promise<string> {
  const parent = path.join(tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(parent, { recursive: true });
  cleanups.push(async () => rm(parent, { recursive: true, force: true }));
  return createProject({
    targetRoot: parent,
    projectName: "m3a-test",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
  });
}

async function seedShot(
  projectRoot: string,
  shotDirName: string,
  shotTitle: string,
  options: { withKeyframe?: boolean; durationSec?: number } = {},
): Promise<void> {
  const shotDir = path.join(projectRoot, "内容/场-001_雨夜巷口/镜头组-001_对峙", shotDirName);
  await mkdir(shotDir, { recursive: true });
  const shotIdMatch = shotDirName.match(/镜头-(\d{1,4}[a-z]?)/iu);
  const rawNum = shotIdMatch?.[1] ?? "001";
  const withKf = options.withKeyframe ?? false;
  const dur = options.durationSec ?? 5;

  await writeFile(
    path.join(shotDir, `00_${shotDirName}.md`),
    [
      `# 镜头-${rawNum}：${shotTitle}`,
      "",
      "## 整镜介绍",
      "",
      `镜头 ${rawNum} 的核心叙事说明。`,
      "",
      `- 目标时长：${dur} 秒`,
      "",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜 01",
      "",
      `- 时长：${dur} 秒`,
      "- 景别：中景",
      "- 机位：平视",
      "- 运动方式：推镜",
      "- 画面运动：镜头缓慢推进",
      "- 声音：雨声",
      "",
      "## 一、本段画面与动作",
      "",
      `主角在巷口站定，${shotTitle}。`,
      "",
      ...(withKf
        ? [
            "## 二、本段关键帧",
            "",
            "#### 关键帧 01",
            "",
            "- 对应分镜：分镜 1",
            "- 关键时刻：主角回头望向雨幕",
            "",
            "```text",
            "雨夜青砖巷口，主角回头望向雨幕，冷色调胶片光影。",
            "```",
            "",
          ]
        : []),
    ].join("\n"),
    "utf8",
  );
}

describe("V6-M3A 诊断聚合与 1-5 步对齐服务", () => {
  it("buildOverviewDashboard 聚合真实 prompt-lint 与 freshness 诊断并保持旧字段兼容", async () => {
    const projectRoot = await makeProjectRoot("avw-m3a-diag-");
    const sceneDir = path.join(projectRoot, "内容/场-001_雨夜巷口");
    const groupDir = path.join(sceneDir, "镜头组-001_对峙");
    await mkdir(groupDir, { recursive: true });
    await writeFile(path.join(sceneDir, "00_场总览.md"), "# 第 1 场：雨夜巷口\n", "utf8");
    await writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组 001：对峙\n", "utf8");
    await seedShot(projectRoot, "镜头-001_开场", "雨夜开场", { withKeyframe: true });

    const step4Rel = "04_图片提示词/场-001_雨夜巷口/镜头组-001_对峙/镜头-001-关键帧-01.md";
    await mkdir(path.dirname(path.join(projectRoot, step4Rel)), { recursive: true });
    await writeFile(
      path.join(projectRoot, step4Rel),
      [
        "# 镜头-001 关键帧 01：图片提示词",
        "",
        "## 快速导读",
        "",
        "- 画面内容：雨夜巷口站定",
        "",
        "## 中文完整版本",
        "",
        "```text",
        "主角站在画面左边，不要出现现代文字。",
        "```",
        "",
        "## 可复制提示词",
        "",
        "```text",
        "主角站在画面左边，不要出现现代文字。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );

    const scriptPath = path.join(projectRoot, "01_概念策划/剧本.md");
    const kernelPath = path.join(projectRoot, "01_概念策划/故事内核.md");
    const step6Path = path.join(projectRoot, "06_执行计划/01_剪映后期.md");
    await writeFile(scriptPath, "# 雨夜巷口\n\n## 第 1 场 雨夜巷口\n\n外景 雨夜\n", "utf8");
    await mkdir(path.join(projectRoot, "_views/obsidian"), { recursive: true });
    await writeFile(
      path.join(projectRoot, "_views/obsidian/manifest.json"),
      JSON.stringify({ files: [{ sourcePath: "01_概念策划/剧本.md", sourceContentHash: "deadbeef" }] }),
      "utf8",
    );
    await mkdir(path.dirname(step6Path), { recursive: true });
    await writeFile(step6Path, "# 剪映后期\n", "utf8");
    const now = Date.now();
    await utimes(kernelPath, new Date(now - 60_000), new Date(now - 60_000));
    await utimes(scriptPath, new Date(now), new Date(now));

    const session = createProjectSession();
    cleanups.push(async () => session.close());
    const opened = await session.openProject(projectRoot);
    expect(opened.ok).toBe(true);

    const dashRes = await buildOverviewDashboard(session);
    expect(dashRes.ok).toBe(true);
    if (!dashRes.ok) return;

    const { data } = dashRes;
    expect(data.steps).toHaveLength(7);
    expect(data.promptLintSummary).toBeDefined();
    expect(data.promptLintSummary!.errorCount + data.promptLintSummary!.warningCount).toBeGreaterThan(0);
    const lintItem = data.promptLintSummary!.items.find((item) => item.relPath === step4Rel);
    expect(lintItem).toBeDefined();
    expect(lintItem?.route).toBe("images");
    expect(lintItem?.shotId).toBe("shot-001");

    expect(data.freshnessSummary).toBeDefined();
    expect(data.freshnessSummary!.staleCount).toBeGreaterThan(0);
    const kernelStale = data.freshnessSummary!.items.find((item) => item.relPath === "01_概念策划/故事内核.md");
    expect(kernelStale).toBeDefined();
    expect(kernelStale?.upstreamRelPath).toBe("01_概念策划/剧本.md");
    expect(kernelStale?.route).toBe("planning");
    for (const stale of data.freshnessSummary!.items) {
      expect(stale.reason).not.toContain("--project");
      expect(stale.reason).not.toContain("ai-video-workflow");
      expect(stale.reason).not.toContain(projectRoot);
    }
    const obsidianStale = data.freshnessSummary!.items.find((item) => item.relPath.startsWith("_views/obsidian/"));
    expect(obsidianStale).toBeDefined();
    expect(obsidianStale?.route).toBe("overview");
  });

  it("Step 1 暴露 00_决策记录.md 与自由抽卡沙盒且 Step 2 解析道具清单表", async () => {
    const projectRoot = await makeProjectRoot("avw-m3a-s12-");
    await writeFile(
      path.join(projectRoot, "01_概念策划/00_决策记录.md"),
      [
        "# 决策记录",
        "",
        "- [x] P0-01 确认画风与时代基调",
        "- [ ] P0-02 确认主角核心冲突",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(projectRoot, "01_概念策划/01_自由抽卡沙盒.md"),
      "# 自由抽卡对比沙盒\n\n| 候选 | 结论 |\n| --- | --- |\n| 方案A | 保留 |\n",
      "utf8",
    );
    await writeFile(
      path.join(projectRoot, "02_世界设定/道具清单.md"),
      [
        "# 道具清单",
        "",
        "## 道具总表（一图一标记）",
        "",
        "| 编号 | 道具名称 | 所属角色 / 场景 | 需要道具图 | 道具图引用标记 | 绑定层外观描述（窄款式 / 材质 / 尺寸） | 参考图相对路径或预留槽位 | 画面中必须避免的内容（已知瑕疵） |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        "| 道具-001 | 黄铜修伞钳 | 沈安 | 是 | `@黄铜修伞钳道具图` | 巴掌大小老式黄铜钳 | 预留槽位：待出图 | 现代塑料手柄 |",
        "",
      ].join("\n"),
      "utf8",
    );

    const session = createProjectSession();
    cleanups.push(async () => session.close());
    const opened = await session.openProject(projectRoot);
    expect(opened.ok).toBe(true);
    const snapshot = session.dataSource!.snapshot;

    const planningDocs = await readProjectDocuments(snapshot, "planning");
    const relPaths1 = planningDocs.documents.map((doc) => doc.relPath);
    expect(relPaths1).toContain("01_概念策划/00_决策记录.md");
    expect(relPaths1).toContain("01_概念策划/01_自由抽卡沙盒.md");

    const decisionDoc = planningDocs.documents.find((doc) => doc.relPath === "01_概念策划/00_决策记录.md")!;
    const checklist = parseDecisionLogChecklist(decisionDoc.content);
    expect(checklist.p0Total).toBe(2);
    expect(checklist.p0Done).toBe(1);

    const settingsDocs = await readProjectDocuments(snapshot, "settings");
    expect(settingsDocs.documents.map((doc) => doc.relPath)).toContain("02_世界设定/道具清单.md");

    const step2Ws = await readStep2SettingsWorkspace(projectRoot, snapshot);
    expect(step2Ws.propInventory).toBeDefined();
    expect(step2Ws.propInventory!.rows.some((r) => r.name === "黄铜修伞钳" && r.avoidTerms === "现代塑料手柄")).toBe(true);
  });

  it("支持插入镜头 007a 排序、agile+on_demand 零关键帧不误报、Seedance 2.5 30s 与 Step 4/5 执行卡/衔接帧读取", async () => {
    const projectRoot = await makeProjectRoot("avw-m3a-align-");
    const sceneDir = path.join(projectRoot, "内容/场-001_雨夜巷口");
    const groupDir = path.join(sceneDir, "镜头组-001_对峙");
    await mkdir(groupDir, { recursive: true });
    await writeFile(path.join(sceneDir, "00_场总览.md"), "# 第 1 场：雨夜巷口\n", "utf8");
    await writeFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组 001：对峙\n", "utf8");

    await seedShot(projectRoot, "镜头-007_追逐", "追入巷口", { withKeyframe: true, durationSec: 8 });
    await seedShot(projectRoot, "镜头-007a_插入补镜", "插入脚部特写", { withKeyframe: false, durationSec: 20 });
    await seedShot(projectRoot, "镜头-008_转身", "巷尾转身", { withKeyframe: true, durationSec: 6 });

    await writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "formatVersion: 1",
        "pack: official-ai-video",
        "ide: codex",
        'aspect_ratio: "16:9"',
        "content:",
        "  format_version: 1",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "  profile: agile",
        "  keyframe_mode: on_demand",
        "platforms:",
        "  image:",
        "    default: gpt-image-2",
        "  video:",
        "    default: seedance",
        "    model: seedance-2.5",
        "    max_shot_seconds: 30",
        "",
      ].join("\n"),
      "utf8",
    );

    const step4Rel = "04_图片提示词/场-001_雨夜巷口/镜头组-001_对峙/镜头-007-关键帧-01.md";
    await mkdir(path.dirname(path.join(projectRoot, step4Rel)), { recursive: true });
    await writeFile(
      path.join(projectRoot, step4Rel),
      [
        "# 镜头-007 关键帧 01：图片提示词",
        "",
        "## 画布执行卡",
        "",
        "- 上传顺序 1：主角三视图",
        "- 比例：16:9",
        "",
        "## 负面约束",
        "",
        "- 现代塑料材质",
        "- 水印、字幕",
        "",
        "## 可复制提示词",
        "",
        "```text",
        "主角冲入雨夜巷口，避免：现代塑料材质、水印。",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );

    const step5Rel = "05_视频提示词/场-001_雨夜巷口/镜头组-001_对峙/镜头-007a.md";
    await mkdir(path.dirname(path.join(projectRoot, step5Rel)), { recursive: true });
    await writeFile(
      path.join(projectRoot, step5Rel),
      [
        "# 镜头-007a：插入脚部特写",
        "",
        "## 负面约束",
        "",
        "- 无配乐、无字幕。",
        "- 不要出现现代球鞋。",
        "",
        "## 可复制提示词",
        "",
        "```text",
        "特写镜头，木屐踏过积水青石板，无配乐、无字幕。",
        "```",
        "",
        "## 画布执行卡",
        "",
        "| 上传顺序 | 槽位占位 | 素材 / 关键帧 | 文件路径 / 状态 |",
        "| --- | --- | --- | --- |",
        "| 1 | `{{Mixed 1}}` | `@镜头-007a_衔接帧` | 衔接帧直驱 |",
        "",
      ].join("\n"),
      "utf8",
    );

    const transitionDir = path.join(projectRoot, "05_视频提示词/_衔接帧");
    await mkdir(transitionDir, { recursive: true });
    await writeFile(path.join(transitionDir, "镜头-007a_衔接帧.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const session = createProjectSession();
    cleanups.push(async () => session.close());
    const openRes = await session.openProject(projectRoot);
    expect(openRes.ok).toBe(true);
    const snapshot = session.dataSource!.snapshot;

    const sbReview = await readStoryboardReview(projectRoot, snapshot);
    const sbShotIds = sbReview.scenes[0]!.groups[0]!.shots.map((s) => s.shotId);
    expect(sbShotIds).toEqual(["shot-007", "shot-007a", "shot-008"]);
    expect(sbReview.scenes[0]!.groups[0]!.shots[1]!.shotNumberLabel).toBe("07a");
    expect(sbReview.workflowProfile).toBe("agile");
    expect(sbReview.keyframeMode).toBe("on_demand");
    expect(sbReview.maxShotSeconds).toBe(30);
    expect(sbReview.videoModelLimit?.displayName).toBe("Seedance 2.5");

    const step4Ws = await readStep4Workspace(projectRoot);
    expect(step4Ws.shots.map((s) => s.shotId)).toEqual(["shot-007", "shot-007a", "shot-008"]);
    expect(step4Ws.workflowProfile).toBe("agile");
    expect(step4Ws.keyframeMode).toBe("on_demand");
    const step4Shot7a = step4Ws.shots.find((s) => s.shotId === "shot-007a")!;
    expect(step4Shot7a.shotNumberLabel).toBe("07a");
    expect(step4Shot7a.keyframes).toHaveLength(0);
    const step4Shot7Kf = step4Ws.shots[0]!.keyframes[0]!;
    expect(step4Shot7Kf.canvasCardText).toContain("主角三视图");
    expect(step4Shot7Kf.negativeConstraints).toContain("现代塑料材质");

    const step5Ws = await readStep5Workspace(projectRoot);
    expect(step5Ws.shots.map((s) => s.shotId)).toEqual(["shot-007", "shot-007a", "shot-008"]);
    expect(step5Ws.workflowProfile).toBe("agile");
    expect(step5Ws.keyframeMode).toBe("on_demand");
    expect(step5Ws.maxShotSeconds).toBe(30);
    expect(step5Ws.videoModelDisplayName).toBe("Seedance 2.5");
    expect(step5Ws.transitionFrames?.some((tf) => tf.fileName === "镜头-007a_衔接帧.png")).toBe(true);

    const step5Shot7a = step5Ws.shots.find((s) => s.shotId === "shot-007a")!;
    expect(step5Shot7a.shotNumberLabel).toBe("07a");
    expect(step5Shot7a.keyframeGate.passed).toBe(true);
    expect(step5Shot7a.keyframeGate.total).toBe(0);
    expect(step5Shot7a.canvasCardText).toContain("衔接帧直驱");
    expect(step5Shot7a.negativeConstraints).toContain("不要出现现代球鞋。");
    expect(step5Shot7a.transitionFrames?.some((tf) => tf.fileName === "镜头-007a_衔接帧.png")).toBe(true);

    // on_demand 零关键帧镜头手动补帧应创建 keyframe-01 而非 keyframe-02
    const addedShot7a = await addStep4Keyframe(projectRoot, {
      shotId: "shot-007a",
      segmentNumber: 1,
      moment: "按需补加特写",
    });
    expect(addedShot7a.keyframes.map((k) => k.id)).toEqual(["keyframe-01"]);
    expect(addedShot7a.activeKeyframeId).toBe("keyframe-01");
  });
});
