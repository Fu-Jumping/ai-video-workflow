import fs from "fs-extra";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { assembleContentTree, shotOverviewSkeleton, storyboardOverviewSkeleton } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import {
  acceptReviewFiles,
  archiveResolvedReviewBatches,
  classifyAutoSummaryFile,
  countArchivedReviewBatches,
  detectUnpushedChanges,
  diffAgainstReviewBaseline,
  initOrReadReviewBaseline,
  initReviewBaseline,
  isReviewQueueError,
  listExternalReviewBatches,
  listReviewQueue,
  pushReviewBatch,
  readBaselineSnapshotText,
  readReviewBaselineStatus,
  realignAutoSummaryReviewFiles,
  verifyAutoSummaryFileSafety,
  type ExternalReviewBatch
} from "../src/lib/review-queue.js";
import { syncProject } from "../src/lib/sync.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function seedSummaryProject(): Promise<{
  projectRoot: string;
  shot1Rel: string;
  shot2Rel: string;
  sceneOverviewRel: string;
  shotOverviewRel: string;
  videoPromptRel: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-2c-summary-"));
  tempRoots.push(root);
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "auto-summary-2c-test",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001");
  const groupDir = path.join(sceneDir, "镜头组-001");
  const shot1Dir = path.join(groupDir, "镜头-001");
  const shot2Dir = path.join(groupDir, "镜头-002");
  await fs.ensureDir(shot1Dir);
  await fs.ensureDir(shot2Dir);

  await fs.outputFile(
    path.join(shot1Dir, "00_镜头-001.md"),
    [
      "# 镜头 001：雨夜开场",
      "",
      "- 观看顺序：1",
      "- 目标时长：8 秒",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "雨夜青石巷，镜头缓慢推近。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "电影写实光影，无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "### 完整视频提示词预览（自动生成）",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.outputFile(
    path.join(shot1Dir, "分镜-01.md"),
    [
      "# 分镜-01：推门望巷",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景平视",
      "- **画面与动作**：林青推开木门望向雨巷。",
      "- **分镜时长**：8 秒",
      "",
      "## 二、关键帧",
      "",
      "无。",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景，林青推开木门望向雨巷。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );

  await fs.outputFile(
    path.join(shot2Dir, "00_镜头-002.md"),
    [
      "# 镜头 002：街口灯光",
      "",
      "- 观看顺序：2",
      "- 目标时长：6 秒",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "（待刷新）",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "街口暖黄路灯在水洼里倒映。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "胶片颗粒质感，无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "### 完整视频提示词预览（自动生成）",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "（待拼装）",
      "<!-- avw:auto:end name=完整视频提示词预览 -->",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.outputFile(
    path.join(shot2Dir, "分镜-01.md"),
    [
      "# 分镜-01：街口水洼",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：特写俯拍",
      "- **画面与动作**：雨滴打碎路灯倒影。",
      "- **分镜时长**：6 秒",
      "",
      "## 二、关键帧",
      "",
      "无。",
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：特写，雨滴打碎路灯倒影。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );

  await assembleContentTree(projectRoot, { force: true });
  await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
  await initOrReadReviewBaseline(projectRoot);

  return {
    projectRoot,
    shot1Rel: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    shot2Rel: "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md",
    sceneOverviewRel: "03_分镜与镜头/场-001/00_场总览.md",
    shotOverviewRel: "03_分镜与镜头/00_镜头总表.md",
    videoPromptRel: "05_视频生成/00_视频发片提示词总单.md"
  };
}

function makeFakeBatch(
  batchId: string,
  status: "pending" | "resolved",
  createdAt: string,
  resolvedAt?: string
): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId,
    source: "external-push",
    status,
    createdAt,
    ...(resolvedAt ? { resolvedAt } : {}),
    title: `批次 ${batchId}`,
    summary: `摘要 ${batchId}`,
    checks: {
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: []
    },
    files: [
      {
        relPath: "01_概念策划/故事内核.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        fieldDiffs: [{ fieldKey: "kv:测试", fieldLabel: "测试", before: "旧", after: "新" }],
        lineDiffSummary: { added: 1, removed: 1 },
        ...(status === "resolved" ? { resolution: "kept" as const, resolvedAt: resolvedAt ?? createdAt } : {})
      }
    ]
  };
}

describe("模块 2C：自动汇总总单分级、防撞车安全重拼、基线状态与已审归档分页", () => {
  test("classifyAutoSummaryFile 精准区分 Tier 1（4 份）与 Tier 2（4 类），并严守 00_镜头-*.md 返回 null 红线", () => {
    // Tier 1（4 份整文件总单）
    expect(classifyAutoSummaryFile("02_世界设定/00_设定总表.md")).toEqual({ tier: 1, label: "世界设定总表" });
    expect(classifyAutoSummaryFile("04_关键帧生成/00_图片发片提示词总单.md")).toEqual({
      tier: 1,
      label: "图片发片提示词总单"
    });
    expect(classifyAutoSummaryFile("05_视频生成/00_视频发片提示词总单.md")).toEqual({
      tier: 1,
      label: "视频发片提示词总单"
    });
    expect(classifyAutoSummaryFile("06_执行计划/03_剪映后期剪辑清单.md")).toEqual({
      tier: 1,
      label: "剪映后期剪辑清单"
    });
    // 反斜杠与锚点容错
    expect(classifyAutoSummaryFile("./04_关键帧生成\\00_图片发片提示词总单.md#shot-001")).toEqual({
      tier: 1,
      label: "图片发片提示词总单"
    });

    // Tier 2（4 类目录级混合总表）
    expect(classifyAutoSummaryFile("03_分镜与镜头/00_镜头总表.md")).toEqual({ tier: 2, label: "镜头总表" });
    expect(classifyAutoSummaryFile("03_分镜与镜头/01_分镜总表.md")).toEqual({ tier: 2, label: "分镜总表" });
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/00_场总览.md")).toEqual({ tier: 2, label: "场次总览" });
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001_雨夜开场/00_场总览.md")).toEqual({
      tier: 2,
      label: "场次总览"
    });
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md")).toEqual({
      tier: 2,
      label: "镜头组总览"
    });
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001_雨夜/镜头组-002_对话/00_镜头组总览.md")).toEqual({
      tier: 2,
      label: "镜头组总览"
    });

    // 硬红线：主分镜镜头文件、分镜正文、深层子目录与人工策划稿绝不归入自动汇总总单
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBeNull();
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-012_特写.md")).toBeNull();
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")).toBeNull();
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/多余子目录/00_场总览.md")).toBeNull();
    expect(classifyAutoSummaryFile("03_分镜与镜头/场-001/镜头组-001/多余子目录/00_镜头组总览.md")).toBeNull();
    expect(classifyAutoSummaryFile("01_概念策划/故事内核.md")).toBeNull();
    expect(classifyAutoSummaryFile("02_世界设定/角色/林青.md")).toBeNull();
  });

  test("Tier 1 总单双批次撞车报 409 driftedFiles 分级信息；安全重拼刷新批次对比且绝不提前推进基线", async () => {
    const { projectRoot, shot1Rel, shot2Rel, videoPromptRel } = await seedSummaryProject();
    const shot1Abs = path.join(projectRoot, ...shot1Rel.split("/"));
    const shot2Abs = path.join(projectRoot, ...shot2Rel.split("/"));
    const videoPromptAbs = path.join(projectRoot, ...videoPromptRel.split("/"));

    // 批次 A 修改镜头 001 并重拼总单
    const shot1Orig = await fs.readFile(shot1Abs, "utf8");
    await fs.writeFile(shot1Abs, shot1Orig.replace("雨夜青石巷，镜头缓慢推近。", "暴雨青石巷，低机位稳步推进。"), "utf8");
    await assembleContentTree(projectRoot, { force: false });
    const pushA = await pushReviewBatch({
      projectRoot,
      title: "批次 A：调整镜头 1",
      summary: "改写镜头 1 前段视频提示词并刷新总单"
    });
    expect(pushA.batch.files.some((f) => f.relPath === videoPromptRel)).toBe(true);

    // 批次 B 修改镜头 002 并重拼总单 -> 导致批次 A 记录的 videoPromptRel 哈希过期撞车
    const shot2Orig = await fs.readFile(shot2Abs, "utf8");
    await fs.writeFile(shot2Abs, shot2Orig.replace("街口暖黄路灯在水洼里倒映。", "街口孤灯在积水中拉长倒影。"), "utf8");
    await assembleContentTree(projectRoot, { force: false });
    const pushB = await pushReviewBatch({
      projectRoot,
      title: "批次 B：调整镜头 2",
      summary: "改写镜头 2 前段视频提示词并刷新总单"
    });
    expect(pushB.batch.files.some((f) => f.relPath === videoPromptRel)).toBe(true);

    // 导演尝试直接保留批次 A 的视频提示词总单 -> 必须抛出 409 review-file-drifted，并带齐分级字段
    let caught: unknown;
    try {
      await acceptReviewFiles(projectRoot, {
        batchId: pushA.batch.batchId,
        relPaths: [videoPromptRel]
      });
    } catch (error) {
      caught = error;
    }
    expect(isReviewQueueError(caught)).toBe(true);
    if (!isReviewQueueError(caught)) return;
    expect(caught.code).toBe("review-file-drifted");
    expect(caught.httpStatus).toBe(409);
    expect(caught.details?.autoSummaryRealignable).toBe(true);
    expect(caught.details?.driftedAutoSummaryPaths).toEqual([videoPromptRel]);
    expect(caught.details?.driftedFiles?.[0]).toMatchObject({
      relPath: videoPromptRel,
      autoSummaryTier: 1,
      autoSummaryLabel: "视频发片提示词总单"
    });

    // 记录重拼前的基线清单与基线快照，验证重拼绝不推进基线（第 4 题 = 1）
    const manifestAbs = path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json");
    const manifestBefore = await fs.readFile(manifestAbs, "utf8");
    const baselineSnapBefore = await readBaselineSnapshotText(projectRoot, videoPromptRel);

    const realignRes = await realignAutoSummaryReviewFiles(projectRoot, {
      batchId: pushA.batch.batchId,
      relPaths: [videoPromptRel]
    });
    expect(realignRes.batchId).toBe(pushA.batch.batchId);
    expect(realignRes.realignedRelPaths).toEqual([videoPromptRel]);
    expect(realignRes.batchUpdated).toBe(true);
    expect(realignRes.files[0]?.tier).toBe(1);

    // 基线清单与快照逐字节不变
    expect(await fs.readFile(manifestAbs, "utf8")).toBe(manifestBefore);
    expect(await readBaselineSnapshotText(projectRoot, videoPromptRel)).toEqual(baselineSnapBefore);

    // 批次 A 中 videoPromptRel 仍为未决（由导演最终确认）且已刷新为最新磁盘内容，随后「保留」应一次通过
    const refreshedBatches = await listExternalReviewBatches(projectRoot);
    const refreshedA = refreshedBatches.find((b) => b.batchId === pushA.batch.batchId)!;
    const refreshedEntry = refreshedA.files.find((f) => f.relPath === videoPromptRel)!;
    expect(refreshedEntry.resolution).toBeUndefined();
    expect(await fs.readFile(videoPromptAbs, "utf8")).toContain("低机位稳步推进");
    expect(await fs.readFile(videoPromptAbs, "utf8")).toContain("拉长倒影");

    const accepted = await acceptReviewFiles(projectRoot, {
      batchId: pushA.batch.batchId,
      relPaths: [videoPromptRel]
    });
    expect(accepted.acceptedRelPaths).toEqual([videoPromptRel]);
  });

  test("Tier 2 手写区未改可安全重拼（不推基线）；手写区被人工改动时 fail-closed 报 content-summary-manual-drift 零覆盖", async () => {
    const { projectRoot, shot1Rel, sceneOverviewRel, shotOverviewRel } = await seedSummaryProject();
    const shot1Abs = path.join(projectRoot, ...shot1Rel.split("/"));
    const sceneOverviewAbs = path.join(projectRoot, ...sceneOverviewRel.split("/"));

    // 1. 修改镜头 001 标题并重拼 -> 00_场总览.md 与 00_镜头总表.md 的自动区同步更新，手写区保持原样
    const shot1Text = await fs.readFile(shot1Abs, "utf8");
    await fs.writeFile(shot1Abs, shot1Text.replace("# 镜头 001：雨夜开场", "# 镜头 001：暴雨开场"), "utf8");
    await assembleContentTree(projectRoot, { force: false });
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "更新镜头时长与目录总表",
      summary: "同步场次总览与镜头总表"
    });
    expect(pushed.batch.files.some((f) => f.relPath === sceneOverviewRel)).toBe(true);
    expect(pushed.batch.files.some((f) => f.relPath === shotOverviewRel)).toBe(true);

    const manifestAbs = path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json");
    const manifestBefore = await fs.readFile(manifestAbs, "utf8");

    // 2. Tier 2 手写区未改 -> 安全重拼放行，且基线不动
    const okRes = await realignAutoSummaryReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [sceneOverviewRel, shotOverviewRel]
    });
    expect(okRes.realignedRelPaths).toEqual([sceneOverviewRel, shotOverviewRel]);
    expect(okRes.files.every((f) => f.tier === 2)).toBe(true);
    expect(await fs.readFile(manifestAbs, "utf8")).toBe(manifestBefore);

    // 3. 在 00_场总览.md 自动区块之外追加人工手写备注 -> 必须 fail-closed 报 409 content-summary-manual-drift 且绝不覆盖手写内容
    const originalOverview = await fs.readFile(sceneOverviewAbs, "utf8");
    const userManualNote = "\n## 导演手写场次调度笔记\n\n本场开篇保留三秒纯雨声，严禁被自动重拼抹除。\n";
    const tamperedOverview = `${originalOverview}${userManualNote}`;
    await fs.writeFile(sceneOverviewAbs, tamperedOverview, "utf8");

    let manualDriftErr: unknown;
    try {
      await realignAutoSummaryReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [sceneOverviewRel]
      });
    } catch (error) {
      manualDriftErr = error;
    }
    expect(isReviewQueueError(manualDriftErr)).toBe(true);
    if (isReviewQueueError(manualDriftErr)) {
      expect(manualDriftErr.code).toBe("content-summary-manual-drift");
      expect(manualDriftErr.httpStatus).toBe(409);
      expect(manualDriftErr.details?.manualDriftRelPaths).toEqual([sceneOverviewRel]);
    }
    // 磁盘手写正文完好无损
    expect(await fs.readFile(sceneOverviewAbs, "utf8")).toBe(tamperedOverview);

    // 4. 指定非自动汇总总单（00_镜头-001.md）-> 必须报 400 review-auto-summary-unsupported
    let unsupportedErr: unknown;
    try {
      await realignAutoSummaryReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [shot1Rel]
      });
    } catch (error) {
      unsupportedErr = error;
    }
    expect(isReviewQueueError(unsupportedErr)).toBe(true);
    if (isReviewQueueError(unsupportedErr)) {
      expect(unsupportedErr.code).toBe("review-auto-summary-unsupported");
      expect(unsupportedErr.httpStatus).toBe(400);
    }
  });

  test("Tier 1 总单缺少或被篡改校验哈希时同样 fail-closed 报 content-summary-manual-drift 零覆盖", async () => {
    const { projectRoot, shot1Rel, videoPromptRel } = await seedSummaryProject();
    const shot1Abs = path.join(projectRoot, ...shot1Rel.split("/"));
    const videoPromptAbs = path.join(projectRoot, ...videoPromptRel.split("/"));

    const shot1Text = await fs.readFile(shot1Abs, "utf8");
    await fs.writeFile(shot1Abs, shot1Text.replace("电影写实光影", "暗调胶片光影"), "utf8");
    await assembleContentTree(projectRoot, { force: false });
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "修改视频提示词后段",
      summary: "更新视频总单"
    });

    const tampered = `${await fs.readFile(videoPromptAbs, "utf8")}\n人工直接加在总单末尾的备注行\n`;
    await fs.writeFile(videoPromptAbs, tampered, "utf8");

    let caught: unknown;
    try {
      await realignAutoSummaryReviewFiles(projectRoot, {
        batchId: pushed.batch.batchId,
        relPaths: [videoPromptRel]
      });
    } catch (error) {
      caught = error;
    }
    expect(isReviewQueueError(caught)).toBe(true);
    if (isReviewQueueError(caught)) {
      expect(caught.code).toBe("content-summary-manual-drift");
      expect(caught.httpStatus).toBe(409);
      expect(caught.details?.manualDriftRelPaths).toEqual([videoPromptRel]);
    }
    expect(await fs.readFile(videoPromptAbs, "utf8")).toBe(tampered);
  });

  test("无基线状态只读查询零写入 + initReviewBaseline 显式初始化与幂等保护", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-2c-baseline-"));
    tempRoots.push(root);
    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "baseline-init-test",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));

    const missingStatus = await readReviewBaselineStatus(projectRoot);
    expect(missingStatus).toEqual({ baselineStatus: "missing" });
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm", "review-baseline"))).toBe(false);

    const firstInit = await initReviewBaseline(projectRoot, { force: false });
    expect(firstInit.alreadyInitialized).toBe(false);
    expect(firstInit.initialized).toBe(true);
    expect(Object.keys(firstInit.manifest.files).length).toBeGreaterThan(0);

    const readyStatus = await readReviewBaselineStatus(projectRoot);
    expect(readyStatus.baselineStatus).toBe("ready");
    expect(readyStatus.baselineFileCount).toBe(Object.keys(firstInit.manifest.files).length);

    const manifestTextAfterFirst = await fs.readFile(
      path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"),
      "utf8"
    );
    const secondInit = await initReviewBaseline(projectRoot, { force: false });
    expect(secondInit.alreadyInitialized).toBe(true);
    expect(await fs.readFile(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"), "utf8")).toBe(
      manifestTextAfterFirst
    );
  });

  test("只读分页查询严格零写盘；显式按月归档与超 50 条写操作自动归档均不删记录且跳过 pending", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-2c-archive-"));
    tempRoots.push(root);
    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "archive-pagination-test",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await initOrReadReviewBaseline(projectRoot, { force: true });

    const queueDir = path.join(projectRoot, ".cranefilm", "review-queue");
    await fs.ensureDir(queueDir);

    // 预置 55 条已处理批次（前 5 条 2026-10，后 50 条 2026-11）+ 1 条待审批次
    for (let i = 1; i <= 55; i += 1) {
      const month = i <= 5 ? "10" : "11";
      const day = String(((i - 1) % 28) + 1).padStart(2, "0");
      const hour = String(Math.floor(i / 29)).padStart(2, "0");
      const min = String(i % 60).padStart(2, "0");
      const ts = `2026-${month}-${day}T${hour}:${min}:00.000Z`;
      const id = `batch-res-${String(i).padStart(3, "0")}`;
      await fs.writeJson(path.join(queueDir, `${id}.json`), makeFakeBatch(id, "resolved", ts, ts), { spaces: 2 });
    }
    const pendingBatch = makeFakeBatch("batch-pending-keep", "pending", "2026-12-01T10:00:00.000Z");
    await fs.writeJson(path.join(queueDir, "batch-pending-keep.json"), pendingBatch, { spaces: 2 });

    // 1. 只读分页 listReviewQueue 绝不写盘、绝不触发自动归档
    const page1 = await listReviewQueue(projectRoot, { resolvedLimit: 20, resolvedOffset: 0 });
    expect(page1.pendingBatches.map((b) => b.batchId)).toEqual(["batch-pending-keep"]);
    expect(page1.resolvedBatches).toHaveLength(20);
    expect(page1.resolvedTotalCount).toBe(55);
    expect(page1.resolvedHasMore).toBe(true);
    expect(page1.archivedCount).toBe(0);
    expect(await fs.pathExists(path.join(queueDir, "archive"))).toBe(false);

    const page3 = await listReviewQueue(projectRoot, { resolvedLimit: 20, resolvedOffset: 40 });
    expect(page3.resolvedBatches).toHaveLength(15);
    expect(page3.resolvedHasMore).toBe(false);

    // 2. 写操作（pushReviewBatch）收尾顺带自动归档超出 50 条的旧终态记录（第 5 题 = 1）
    const kernelAbs = path.join(projectRoot, "01_概念策划", "故事内核.md");
    await fs.writeFile(kernelAbs, "# 故事内核\n\n- 一句话前提：触发写操作自动归档\n", "utf8");
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "触发自动归档的推送",
      summary: "验证超 50 条终态记录自动归档"
    });
    expect(pushed.batch.status).toBe("pending");

    // 最旧的 5 条（2026-10）被原子移至 .cranefilm/review-queue/archive/2026-10/，原记录完整保留
    expect(await countArchivedReviewBatches(projectRoot)).toBe(5);
    for (let i = 1; i <= 5; i += 1) {
      const id = `batch-res-${String(i).padStart(3, "0")}`;
      const archivedAbs = path.join(queueDir, "archive", "2026-10", `${id}.json`);
      expect(await fs.pathExists(archivedAbs)).toBe(true);
      expect(await fs.pathExists(path.join(queueDir, `${id}.json`))).toBe(false);
      const parsed = (await fs.readJson(archivedAbs)) as ExternalReviewBatch;
      expect(parsed.batchId).toBe(id);
    }

    // 热路径 listExternalReviewBatches 跳过 archive/，不触碰 pending 批次
    const hotBatches = await listExternalReviewBatches(projectRoot);
    expect(hotBatches.filter((b) => b.status === "pending").map((b) => b.batchId).sort()).toEqual(
      ["batch-pending-keep", pushed.batch.batchId].sort()
    );
    expect(hotBatches.filter((b) => b.status === "resolved")).toHaveLength(50);

    // 3. 手动显式归档 archiveResolvedReviewBatches({ keepRecent: 20 }) 再归档 30 条
    const manualArchive = await archiveResolvedReviewBatches(projectRoot, { keepRecent: 20 });
    expect(manualArchive.archivedCount).toBe(30);
    expect(manualArchive.remainingResolvedCount).toBe(20);
    expect(await countArchivedReviewBatches(projectRoot)).toBe(35);

    const afterManual = await listReviewQueue(projectRoot, { resolvedLimit: 20, resolvedOffset: 0 });
    expect(afterManual.resolvedTotalCount).toBe(20);
    expect(afterManual.resolvedHasMore).toBe(false);
    expect(afterManual.archivedCount).toBe(35);
    expect(afterManual.pendingBatches).toHaveLength(2);
  });

  test("P1-3: .cranefilm/ 已存在时，listReviewQueue / listExternalReviewBatches / detectUnpushedChanges / diffAgainstReviewBaseline 100% 零写盘且绝不创建 .review.lock", async () => {
    const { projectRoot } = await seedSummaryProject();
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm"))).toBe(true);

    const openSpy = vi.spyOn(fsp, "open");
    const writeSpy = vi.spyOn(fsp, "writeFile");
    const unlinkSpy = vi.spyOn(fsp, "unlink");

    const page = await listReviewQueue(projectRoot, { resolvedLimit: 20, resolvedOffset: 0 });
    expect(page.baselineStatus).toBe("ready");
    const batches = await listExternalReviewBatches(projectRoot);
    expect(Array.isArray(batches)).toBe(true);
    const diffs = await diffAgainstReviewBaseline(projectRoot);
    expect(diffs).toEqual([]);
    const unpushed = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    expect(unpushed).toBeNull();

    expect(openSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm", ".review.lock"))).toBe(false);
  });

  test("P1-4 & P2-3: Tier 2 文件被删且基线含人工手写内容（或基线快照缺失）fail-closed 拒绝覆写；默认骨架（含镜头总表/分镜总表）允许重建", async () => {
    const { projectRoot, shotOverviewRel, sceneOverviewRel } = await seedSummaryProject();
    const storyboardOverviewRel = "03_分镜与镜头/01_分镜总表.md";

    // P2-3: 新增无基线的 00_镜头总表.md / 01_分镜总表.md 在与官方骨架一致时放行
    expect(
      verifyAutoSummaryFileSafety({
        relPath: shotOverviewRel,
        tier: 2,
        diskText: shotOverviewSkeleton(),
        baselineText: null,
        hasBaselineEntry: false
      })
    ).toEqual({ ok: true });
    expect(
      verifyAutoSummaryFileSafety({
        relPath: storyboardOverviewRel,
        tier: 2,
        diskText: storyboardOverviewSkeleton(),
        baselineText: null,
        hasBaselineEntry: false
      })
    ).toEqual({ ok: true });

    // P1-4: 00_镜头总表.md 被删但基线未改手写区（与默认骨架一致）允许重拼
    expect(
      verifyAutoSummaryFileSafety({
        relPath: shotOverviewRel,
        tier: 2,
        diskText: null,
        baselineText: shotOverviewSkeleton(),
        hasBaselineEntry: true
      })
    ).toEqual({ ok: true });

    // P1-4: 00_镜头总表.md 被删但基线快照缺失 -> fail-closed 拒绝
    const missingSnap = verifyAutoSummaryFileSafety({
      relPath: shotOverviewRel,
      tier: 2,
      diskText: null,
      baselineText: null,
      hasBaselineEntry: true
    });
    expect(missingSnap.ok).toBe(false);
    if (!missingSnap.ok) {
      expect(missingSnap.reason).toContain("请使用撤销恢复原稿而非自动重拼");
    }

    // P1-4 端到端：在基线里写入含导演手写备注的 00_场总览.md，随后删除磁盘文件并推送批次，调用 realignAutoSummaryReviewFiles 必须 409 拒绝且不重建空骨架
    const sceneOverviewAbs = path.join(projectRoot, ...sceneOverviewRel.split("/"));
    const withManualInBaseline = `${await fs.readFile(sceneOverviewAbs, "utf8")}\n## 导演手写备注\n\n务必保留雨声节奏。\n`;
    await fs.writeFile(sceneOverviewAbs, withManualInBaseline, "utf8");
    await initOrReadReviewBaseline(projectRoot, { force: true });

    await fs.remove(sceneOverviewAbs);
    const pushedDeleted = await pushReviewBatch({
      projectRoot,
      title: "误删含手写备注的场次总览",
      summary: "验证 Tier 2 被删且基线含手写区时 fail-closed"
    });

    let caught: unknown;
    try {
      await realignAutoSummaryReviewFiles(projectRoot, {
        batchId: pushedDeleted.batch.batchId,
        relPaths: [sceneOverviewRel]
      });
    } catch (error) {
      caught = error;
    }
    expect(isReviewQueueError(caught)).toBe(true);
    if (isReviewQueueError(caught)) {
      expect(caught.code).toBe("content-summary-manual-drift");
      expect(caught.httpStatus).toBe(409);
      expect(caught.message).toContain("请使用撤销恢复原稿而非自动重拼");
    }
    // 绝不放行用空骨架重建覆盖
    expect(await fs.pathExists(sceneOverviewAbs)).toBe(false);
  });

  test("P1-5: 指定子集 relPaths 重拼时仅落盘集合内目标文件，绝不顺手改写其他文件导致连环漂移", async () => {
    const { projectRoot, shot1Rel, shot2Rel, shotOverviewRel, videoPromptRel } = await seedSummaryProject();
    const shot1Abs = path.join(projectRoot, ...shot1Rel.split("/"));
    const shot2Abs = path.join(projectRoot, ...shot2Rel.split("/"));
    const shotOverviewAbs = path.join(projectRoot, ...shotOverviewRel.split("/"));
    const videoPromptAbs = path.join(projectRoot, ...videoPromptRel.split("/"));

    // 先修改镜头 1 并重拼推审（批次里同时包含 videoPromptRel 与 shotOverviewRel）
    await fs.writeFile(
      shot1Abs,
      (await fs.readFile(shot1Abs, "utf8"))
        .replace("# 镜头 001：雨夜开场", "# 镜头 001：大雨开场")
        .replace("雨夜青石巷，镜头缓慢推近。", "大雨青石巷，缓慢推近。"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: false });
    const pushed = await pushReviewBatch({
      projectRoot,
      title: "修改镜头 1 并刷新总单",
      summary: "批次含视频提示词总单与镜头总表"
    });
    expect(pushed.batch.files.some((f) => f.relPath === videoPromptRel)).toBe(true);
    expect(pushed.batch.files.some((f) => f.relPath === shotOverviewRel)).toBe(true);

    // 再直接改镜头 2 的标题与前段提示词，但暂不重拼（此时全量 assemble 会同时改写 shotOverviewRel、videoPromptRel 与 00_镜头-002.md）
    await fs.writeFile(
      shot2Abs,
      (await fs.readFile(shot2Abs, "utf8"))
        .replace("# 镜头 002：街口灯光", "# 镜头 002：深夜街灯")
        .replace("街口暖黄路灯在水洼里倒映。", "深夜孤灯在水洼里微微晃动。"),
      "utf8"
    );
    const shotOverviewBefore = await fs.readFile(shotOverviewAbs, "utf8");
    const shot2Before = await fs.readFile(shot2Abs, "utf8");

    // 仅对子集 [videoPromptRel] 执行重拼
    const realignSub = await realignAutoSummaryReviewFiles(projectRoot, {
      batchId: pushed.batch.batchId,
      relPaths: [videoPromptRel]
    });
    expect(realignSub.realignedRelPaths).toEqual([videoPromptRel]);
    expect(await fs.readFile(videoPromptAbs, "utf8")).toContain("深夜孤灯在水洼里微微晃动");

    // 其他文件（00_镜头总表.md、00_镜头-002.md）在磁盘上必须逐字节原封不动！
    expect(await fs.readFile(shotOverviewAbs, "utf8")).toBe(shotOverviewBefore);
    expect(await fs.readFile(shot2Abs, "utf8")).toBe(shot2Before);
  });

  test("P1-6 & P2-4: archiveMonthForBatch 严格校验合法年月范围并逐级回退；非法 createdAt 安全跳过；归档重名加短后缀防覆盖", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-p1-6-archive-"));
    tempRoots.push(root);
    const projectRoot = await createProject({
      targetRoot: root,
      projectName: "archive-month-safety",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await initOrReadReviewBaseline(projectRoot, { force: true });

    const queueDir = path.join(projectRoot, ".cranefilm", "review-queue");
    await fs.ensureDir(queueDir);

    // 1) 非法 resolvedAt（月份 99）但合法 createdAt（2026-08）-> 应回退到 2026-08
    const bFallbackCreated = makeFakeBatch(
      "batch-invalid-resolved-month",
      "resolved",
      "2026-08-15T10:00:00.000Z",
      "2026-99-01T00:00:00.000Z"
    );
    await fs.writeJson(path.join(queueDir, `${bFallbackCreated.batchId}.json`), bFallbackCreated, { spaces: 2 });

    // 2) resolvedAt 与 createdAt 均非法 -> 应回退到当前 UTC YYYY-MM
    const bFallbackNow = makeFakeBatch(
      "batch-both-invalid-month",
      "resolved",
      "1969-13-40T00:00:00.000Z",
      "2026-00-01T00:00:00.000Z"
    );
    await fs.writeJson(path.join(queueDir, `${bFallbackNow.batchId}.json`), bFallbackNow, { spaces: 2 });

    // 3) 归档目标文件已存在 -> 必须附加短后缀，绝不静默覆盖已有归档文件
    const bCollision = makeFakeBatch(
      "batch-dup-name",
      "resolved",
      "2026-07-10T10:00:00.000Z",
      "2026-07-10T12:00:00.000Z"
    );
    await fs.writeJson(path.join(queueDir, `${bCollision.batchId}.json`), bCollision, { spaces: 2 });
    const existingArchiveAbs = path.join(queueDir, "archive", "2026-07", `${bCollision.batchId}.json`);
    await fs.outputJson(existingArchiveAbs, { ...bCollision, title: "早先已归档原件（绝不能被覆盖）" }, { spaces: 2 });

    // 4) 缺少字符串 createdAt 的损坏批次 JSON -> listExternalReviewBatches 安全跳过不崩溃
    await fs.writeJson(
      path.join(queueDir, "batch-missing-createdat.json"),
      {
        schemaVersion: 1,
        batchId: "batch-missing-createdat",
        source: "external-push",
        status: "resolved",
        createdAt: 123456,
        title: "无合法时间",
        summary: "测试",
        checks: bFallbackCreated.checks,
        files: []
      },
      { spaces: 2 }
    );

    const listed = await listExternalReviewBatches(projectRoot);
    expect(listed.some((b) => b.batchId === "batch-missing-createdat")).toBe(false);

    const archived = await archiveResolvedReviewBatches(projectRoot, { keepRecent: 0 });
    expect(archived.archivedCount).toBe(3);

    const now = new Date();
    const expectedUtcMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

    expect(archived.archivePaths).toContain(".cranefilm/review-queue/archive/2026-08/batch-invalid-resolved-month.json");
    expect(archived.archivePaths).toContain(`.cranefilm/review-queue/archive/${expectedUtcMonth}/batch-both-invalid-month.json`);
    expect(await fs.pathExists(path.join(queueDir, "archive", "2026-99"))).toBe(false);
    expect(await fs.pathExists(path.join(queueDir, "archive", "2026-00"))).toBe(false);

    // 验证重名归档保留了早先原件且新归档使用了安全短后缀
    const existingAfter = (await fs.readJson(existingArchiveAbs)) as { title: string };
    expect(existingAfter.title).toBe("早先已归档原件（绝不能被覆盖）");
    const suffixedPath = archived.archivePaths.find((p) => p.startsWith(".cranefilm/review-queue/archive/2026-07/batch-dup-name-"));
    expect(suffixedPath).toBeDefined();
    expect(await fs.pathExists(path.join(projectRoot, ...suffixedPath!.split("/")))).toBe(true);
    expect(await countArchivedReviewBatches(projectRoot)).toBe(4);
  });
});
