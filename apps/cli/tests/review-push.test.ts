import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import {
  acceptReviewFiles,
  detectUnpushedChanges,
  diffAgainstReviewBaseline,
  initOrReadReviewBaseline,
  listExternalReviewBatches,
  pushReviewBatch,
  revertReviewFiles,
  safeResolveProjectPath
} from "../src/lib/review-queue.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function createSampleProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-review-push-"));
  tempRoots.push(root);
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "review-demo",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });

  const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await fs.ensureDir(shotDir);
  await fs.writeFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
    "# 场-001：晨光集市\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
    "# 镜头组-001：开场推门\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头 001：推门见光",
      "",
      "- 观看顺序：1",
      "- 目标时长：10秒",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "写实电影质感。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "自然光影收尾。",
      "<!-- avw:manual:end name=视频提示词后段 -->"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：推门入室",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景。",
      "- **画面与动作**：人物推开木门走进铺面。",
      "",
      "## 二、本段关键帧",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "- 关键时刻：门刚推开半扇",
      "",
      "```text",
      "人物推开木门半扇，清晨阳光斜照入室内。",
      "```",
      "",
      "## 三、视频提示词",
      "",
      "```text",
      "镜头1：中景跟拍人物推开木门走进铺面，无配乐、无字幕。",
      "```"
    ].join("\n"),
    "utf8"
  );

  await assembleContentTree(projectRoot, { force: true, skipBackup: true });
  // createProject 现在会自动初始化初始基线；本测试夹具在补充镜头后再测 baseline-init 流程，故先清除自动基线。
  await fs.remove(path.join(projectRoot, ".cranefilm", "review-baseline"));
  return projectRoot;
}

describe("review-queue baseline, diff, push, catch-all, accept & revert", () => {
  test("initializes baseline idempotently and excludes _媒体/ and .cranefilm/", async () => {
    const projectRoot = await createSampleProject();
    await fs.ensureDir(path.join(projectRoot, "04_关键帧生成", "场-001", "镜头组-001", "_媒体"));
    await fs.writeFile(
      path.join(projectRoot, "04_关键帧生成", "场-001", "镜头组-001", "_媒体", "ignore.md"),
      "ignored",
      "utf8"
    );

    const first = await initOrReadReviewBaseline(projectRoot);
    expect(first.initialized).toBe(true);
    expect(first.fileCount).toBeGreaterThan(0);
    expect(Object.keys(first.manifest.files)).not.toContain(
      "04_关键帧生成/场-001/镜头组-001/_媒体/ignore.md"
    );
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"))).toBe(true);

    const second = await initOrReadReviewBaseline(projectRoot);
    expect(second.initialized).toBe(false);
    expect(second.manifest.initializedAt).toBe(first.manifest.initializedAt);
  });

  test("diffs Markdown fields, pushes batch with verify/lint/freshness checks, and accepts changes", async () => {
    const projectRoot = await createSampleProject();
    await initOrReadReviewBaseline(projectRoot);

    const storyboardPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    const original = await fs.readFile(storyboardPath, "utf8");
    const updated = original
      .replace("- **景别与视角**：中景。", "- **景别与视角**：近景特写。")
      .replace("人物推开木门走进铺面。", "人物缓缓推开木门走进铺面。");
    await fs.writeFile(storyboardPath, updated, "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const diffs = await diffAgainstReviewBaseline(projectRoot);
    const sbDiff = diffs.find((d) => d.relPath === "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    expect(sbDiff).toBeDefined();
    expect(sbDiff?.changeType).toBe("modified");
    expect(sbDiff?.fieldDiffs.some((f) => f.fieldLabel === "景别与视角" && f.before === "中景。" && f.after === "近景特写。")).toBe(true);

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "收紧第 1 镜景别",
      summary: "将第 1 段景别由中景改为近景特写并重拼内容树",
      groupNote: "场-001 精修"
    });
    expect(pushed.batch.status).toBe("pending");
    expect(pushed.batch.source).toBe("external-push");
    expect(pushed.batch.files.length).toBeGreaterThanOrEqual(1);
    expect(typeof pushed.batch.checks.verifyIssueCount).toBe("number");
    expect(typeof pushed.batch.checks.lintWarningCount).toBe("number");
    expect(typeof pushed.batch.checks.staleCount).toBe("number");

    // 全部已覆盖时，漏推兜底返回 null
    expect(await detectUnpushedChanges(projectRoot)).toBeNull();

    // 导演「保留」全部改动后，基线更新，批次转为 resolved
    const relPaths = pushed.batch.files.map((f) => f.relPath);
    const accepted = await acceptReviewFiles(projectRoot, { batchId: pushed.batch.batchId, relPaths });
    expect(accepted.resolvedBatchIds).toContain(pushed.batch.batchId);
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);

    const batches = await listExternalReviewBatches(projectRoot);
    expect(batches[0]?.status).toBe("resolved");
  });

  test("detects unpushed direct edits as __unpushed__ and reverts with content reassembly", async () => {
    const projectRoot = await createSampleProject();
    await initOrReadReviewBaseline(projectRoot);

    const storyboardRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const storyboardAbs = path.join(projectRoot, ...storyboardRel.split("/"));
    const baselineText = await fs.readFile(storyboardAbs, "utf8");
    await fs.writeFile(storyboardAbs, baselineText.replace("中景。", "全景远眺。"), "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const unpushed = await detectUnpushedChanges(projectRoot);
    expect(unpushed).not.toBeNull();
    expect(unpushed?.batchId).toBe("__unpushed__");
    expect(unpushed?.source).toBe("unpushed-catchall");
    expect(unpushed?.files.some((f) => f.relPath === storyboardRel)).toBe(true);

    // 导演「撤销」分镜改动后，自动重跑 content assemble 使衍生执行文件一并回到基线
    const reverted = await revertReviewFiles(projectRoot, {
      batchId: "__unpushed__",
      relPaths: [storyboardRel]
    });
    expect(reverted.revertedRelPaths).toEqual([storyboardRel]);
    expect(reverted.reassembled).toBe(true);
    expect(await fs.readFile(storyboardAbs, "utf8")).toBe(baselineText);
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);
  });

  test("rejects path traversal and symlink escape in safeResolveProjectPath", async () => {
    const projectRoot = await createSampleProject();
    expect((await safeResolveProjectPath(projectRoot, "../outside.md")).ok).toBe(false);
    expect((await safeResolveProjectPath(projectRoot, "/etc/passwd")).ok).toBe(false);
    expect((await safeResolveProjectPath(projectRoot, "C:\\temp\\bad.md")).ok).toBe(false);
    expect((await safeResolveProjectPath(projectRoot, "")).ok).toBe(false);
    expect((await safeResolveProjectPath(projectRoot, "01_概念策划/剧本.md")).ok).toBe(true);
  });

  test("CLI review baseline-init and review push commands work with --json", async () => {
    const projectRoot = await createSampleProject();
    const cliDist = path.resolve(__dirname, "..", "dist", "index.js");
    expect(await fs.pathExists(cliDist)).toBe(true);

    const initOut = await execFileAsync(process.execPath, [
      cliDist,
      "review",
      "baseline-init",
      "--project",
      projectRoot,
      "--json"
    ]);
    const initJson = JSON.parse(initOut.stdout) as { initialized: boolean; fileCount: number };
    expect(initJson.initialized).toBe(true);
    expect(initJson.fileCount).toBeGreaterThan(0);

    const scriptPath = path.join(projectRoot, "01_概念策划", "剧本.md");
    const scriptText = await fs.readFile(scriptPath, "utf8");
    await fs.writeFile(scriptPath, `${scriptText}\n\n> 补充台词：早市开摊了！\n`, "utf8");

    const pushOut = await execFileAsync(process.execPath, [
      cliDist,
      "review",
      "push",
      "--project",
      projectRoot,
      "--title",
      "补充开摊台词",
      "--summary",
      "在剧本末尾补充一行开摊台词",
      "--json"
    ]);
    const pushJson = JSON.parse(pushOut.stdout) as { batch: { status: string; files: Array<{ relPath: string }> } };
    expect(pushJson.batch.status).toBe("pending");
    expect(pushJson.batch.files.some((f) => f.relPath === "01_概念策划/剧本.md")).toBe(true);
  });
});
