import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { checkProjectFreshness } from "../src/lib/doctor.js";
import { analyzeImageNodeImpact, analyzeImpact } from "../src/lib/impact.js";
import { createProject } from "../src/lib/init.js";
import { writeState } from "../src/lib/libtv/project-binding.js";
import type { LibTvState } from "../src/lib/libtv/types.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const tempDirs: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const dirSymlinkType: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function seedD64Project(
  prefix: string,
  options?: { imagePlatform?: "openai" | "midjourney" | "gpt-image-2" | "dreamina" | "none" }
): Promise<string> {
  const base = await makeTempDir(prefix);
  const projectRoot = await createProject({
    targetRoot: base,
    projectName: "demo-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: options?.imagePlatform ?? "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
  return projectRoot;
}

describe("Stage 2 S2-4a regressions: doctor (U-027), impact (U-028), verify (U-029 + U-033)", () => {
  test("U-027: checkProjectFreshness detects stale D64 storyboards via @token/ref:id, setting overview, dispatch sheets, Step 6/7, and standalone obsidian manifest", async () => {
    const root = await makeTempDir("avw-u027-fresh-");
    const rolePath = path.join(root, "02_世界设定/角色/阿岚/00_阿岚.md");
    const overviewPath = path.join(root, "02_世界设定/00_设定总表.md");
    const kernelPath = path.join(root, "01_概念策划/故事内核.md");
    const sb1Path = path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    const sb2Path = path.join(root, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md");
    const sheet4Path = path.join(root, "04_关键帧生成/00_图片发片提示词总单.md");
    const sheet5Path = path.join(root, "05_视频生成/00_视频发片提示词总单.md");
    const step6Path = path.join(root, "06_执行计划/00_执行计划.md");
    const step7Path = path.join(root, "07_发布物料/00_发布总表.md");

    await fs.outputFile(kernelPath, "# 故事内核\n\n阿岚进城。\n", "utf8");
    await fs.outputFile(
      rolePath,
      "# 阿岚\n\n- ID：chr-000000000000000000000001\n- 主角色：是\n- 三视图引用：@阿岚三视图\n",
      "utf8"
    );
    await fs.outputFile(overviewPath, "# 设定总表\n", "utf8");
    await fs.outputFile(sb1Path, "# 分镜-01\n\n画面：@阿岚三视图 站在桥头。\n", "utf8");
    await fs.outputFile(sb2Path, "# 分镜-02\n\n画面：[@阿岚](ref:chr-000000000000000000000001) 回头看。\n", "utf8");
    await fs.outputFile(sheet4Path, "# 图片发片总单\n\n@阿岚三视图\n", "utf8");
    await fs.outputFile(sheet5Path, "# 视频发片总单\n\n@阿岚三视图\n", "utf8");
    await fs.outputFile(step6Path, "# 执行计划\n", "utf8");
    await fs.outputFile(step7Path, "# 发布总表\n", "utf8");

    const oldSec = Math.floor(Date.now() / 1000) - 300;
    const newSec = oldSec + 200;
    for (const file of [kernelPath, overviewPath, sb1Path, sb2Path, sheet4Path, sheet5Path, step6Path, step7Path]) {
      await fs.utimes(file, oldSec, oldSec);
    }
    await fs.utimes(rolePath, newSec, newSec);

    const report = await checkProjectFreshness(root, { thresholdSeconds: 2 });
    const stalePaths = new Set(report.staleItems.map((item) => item.downstreamPath));
    expect(stalePaths.has("02_世界设定/00_设定总表.md")).toBe(true);
    expect(stalePaths.has("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md")).toBe(true);
    expect(stalePaths.has("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md")).toBe(true);
    expect(stalePaths.has("04_关键帧生成/00_图片发片提示词总单.md")).toBe(true);
    expect(stalePaths.has("05_视频生成/00_视频发片提示词总单.md")).toBe(true);
    expect(stalePaths.has("06_执行计划/00_执行计划.md")).toBe(true);
    expect(stalePaths.has("07_发布物料/00_发布总表.md")).toBe(true);

    // Standalone _views/obsidian manifest check runs even when neither 剧本.md nor Step 2 files exist.
    const obsidianOnlyRoot = await makeTempDir("avw-u027-obsidian-only-");
    await fs.outputFile(path.join(obsidianOnlyRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 新内容\n", "utf8");
    await fs.outputJson(path.join(obsidianOnlyRoot, "_views/obsidian/投影清单.json"), {
      files: [
        {
          sourcePath: "03_分镜与镜头/场-001/00_场总览.md",
          sourceContentHash: "outdated-hash-value"
        }
      ]
    });
    const obsidianOnlyReport = await checkProjectFreshness(obsidianOnlyRoot, { thresholdSeconds: 2 });
    expect(
      obsidianOnlyReport.staleItems.some(
        (item) => item.downstreamPath === "_views/obsidian/投影清单.json" && item.reason.includes("哈希已过期")
      )
    ).toBe(true);

    // Symlinked 03_分镜与镜头 directory pointing outside root is safely skipped.
    const outsideDir = await makeTempDir("avw-u027-outside-");
    await fs.outputFile(path.join(outsideDir, "00_镜头-001.md"), "# 外部文件\n\n@阿岚三视图\n", "utf8");
    const symRoot = await makeTempDir("avw-u027-sym-");
    await fs.outputFile(
      path.join(symRoot, "02_世界设定/角色/阿岚/00_阿岚.md"),
      "# 阿岚\n\n- 主角色：是\n- 三视图引用：@阿岚三视图\n",
      "utf8"
    );
    await fs.symlink(outsideDir, path.join(symRoot, "03_分镜与镜头"), dirSymlinkType);
    const symReport = await checkProjectFreshness(symRoot, { thresholdSeconds: 0 });
    expect(symReport.staleItems.some((item) => item.downstreamPath.includes("00_镜头-001.md"))).toBe(false);
  });

  test("U-028: analyzeImpact propagates Step 2 body edits via declared @token, includes 00_镜头-NNN, skips symlinks, and warns on missing image node/state", async () => {
    const projectRoot = await makeTempDir("avw-u028-impact-");
    await fs.outputFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "formatVersion: 1",
        'minAppVersion: "0.1.0"',
        "pack: official-ai-video",
        "ide: codex",
        "platforms:",
        "  image:",
        "    default: openai",
        "  video:",
        "    default: seedance",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "content:",
        "  format_version: 1"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定/角色/林小满/00_林小满.md"),
      [
        "# 林小满",
        "",
        "- ID：chr-000000000000000000000009",
        "- 主角色：是",
        "- 三视图引用：@林小满三视图",
        "",
        "## 外观特征",
        "",
        "- 脚穿一双磨损的红色帆布鞋。"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"),
      "# 镜头 001\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"),
      "# 分镜-01\n\n## 一、本段正文（画面与动作）\n\n@林小满三视图 快步走过巷口。\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"),
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "### 镜头 001",
        "巷口镜头。",
        "<!-- avw:dispatch:end -->"
      ].join("\n"),
      "utf8"
    );

    // Symlinked step directory outside root must not be read.
    const outsideDir = await makeTempDir("avw-u028-outside-");
    await fs.outputFile(path.join(outsideDir, "secret.md"), "红色帆布鞋\n", "utf8");
    await fs.symlink(outsideDir, path.join(projectRoot, "06_执行计划"), dirSymlinkType);

    const impact = await analyzeImpact(projectRoot, "红色帆布鞋");
    expect(impact.matches.map((m) => m.relPath)).toEqual(["02_世界设定/角色/林小满/00_林小满.md"]);
    const reviewPaths = impact.reviewCandidates.map((r) => r.relPath);
    expect(reviewPaths).toContain("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    expect(reviewPaths).toContain("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    expect(reviewPaths).toContain("05_视频生成/00_视频发片提示词总单.md#shot-001");
    expect(reviewPaths.some((p) => p.includes("secret.md"))).toBe(false);

    // Missing .libtv/state.json warns explicitly.
    const noStateImpact = await analyzeImageNodeImpact(projectRoot, "i-missing-01");
    expect(noStateImpact.notes.some((n) => n.includes(".libtv/state.json"))).toBe(true);

    // Existing state without matching nodeId warns explicitly.
    const state: LibTvState = {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [],
      videos: [],
      updatedAt: new Date().toISOString()
    };
    await writeState(projectRoot, state);
    const unknownNodeImpact = await analyzeImageNodeImpact(projectRoot, "i-unknown-999");
    expect(unknownNodeImpact.notes.some((n) => n.includes("i-unknown-999") && n.includes("切勿误判"))).toBe(true);
  });

  test("U-029 & U-033: verifyProject catches UNC links, Midjourney negative stylize/--s/backtick raw, step-scoped filtering, undeclared ref:ids, .tmp/已迁移 ignore, and fence-aware prompt parsing", async () => {
    const projectRoot = await seedD64Project("avw-u029-verify-", { imagePlatform: "midjourney" });

    // 1. Nested project inside .tmp and 已迁移 must NOT trigger nested-project
    await fs.outputFile(path.join(projectRoot, ".tmp", "backup-copy", "project.config.yaml"), "pack: official-ai-video\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "已迁移", "legacy-copy", "project.config.yaml"), "pack: official-ai-video\n", "utf8");

    // 2. Windows UNC path in Markdown triggers absolute-path-link
    const uncPath = "\\\\" + "fileserver\\share\\clip.md";
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      `# 故事内核\n\n参考外部文件：[内网素材](${uncPath})\n`,
      "utf8"
    );

    // 3. Step 3 uses undeclared ref:chr-... even when Step 2 has zero declared IDs
    const shotDir = path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：开场",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "[@假角色](ref:chr-999999999999999999999999) 走进茶馆。",
        ""
      ].join("\n"),
      "utf8"
    );

    // 4. Step 5 dispatch section with broken shot count should NOT block `--step 3`
    await fs.outputFile(
      path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"),
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "### 镜头 001 视频",
        "",
        "#### 可复制提示词",
        "",
        "````text",
        "### 声音要求",
        "镜头1：茶馆。",
        "```inner```",
        "镜头2：多余段。",
        "````",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n"),
      "utf8"
    );

    // 5. Step 4 Midjourney dispatch section with backticked `--style raw`, negative `--s -50`, and 4-backtick fenced prompt
    const exact1020 = "A".repeat(1020);
    const chinese190 = "这是一段用于测试中文完整版本长度下限的详细画面描述，包含晨雾中的古镇石桥、湿润青石板反光与人物侧面轮廓。".repeat(4);
    await fs.outputFile(
      path.join(projectRoot, "04_关键帧生成/00_图片发片提示词总单.md"),
      [
        "# 图片发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=image scene=scene-001 group=group-001 shot=shot-001 keyframe=keyframe-01 -->",
        "### 镜头-001 关键帧 01",
        "",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 1",
        "- 关键时刻：进门",
        "",
        "#### 快速导读",
        "",
        "清晨茶馆入口。",
        "",
        "#### 平台执行参数",
        "",
        "- 平台：midjourney",
        "- 版本：--v 8.2",
        "- 画幅：--ar 16:9",
        "- 风格参数：`--style raw`（工作区默认）",
        "",
        "#### 中文完整版本",
        "",
        "```text",
        chinese190,
        "```",
        "",
        "#### 可复制提示词",
        "",
        "````text",
        `${exact1020} --s -50`,
        "### inner heading inside 4-backtick fence",
        "```triple backtick sample```",
        "````",
        "",
        "避免：不要现代电线杆。",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n"),
      "utf8"
    );

    // `--step 3` must NOT fail on Step 5 contract, and MUST catch undeclared ref:chr-999...
    const step3Res = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 3 });
    expect(step3Res.issues.some((i) => i.code === "nested-project")).toBe(false);
    expect(step3Res.issues.some((i) => i.code === "invalid-step5-contract")).toBe(false);
    expect(step3Res.issues.some((i) => i.code === "undeclared-reference-asset" && i.message.includes("chr-999999999999999999999999"))).toBe(true);
    expect(step3Res.issues.some((i) => i.code === "absolute-path-link")).toBe(true);

    // Full verify checks Step 4 Midjourney AND Step 5 contract:
    // - `--style raw` wrapped in backticks + Chinese paren is ACCEPTED (no invalid-step4-midjourney-style-parameter)
    // - `--s -50` in promptBlock is CAUGHT as invalid-step4-midjourney-stylize-range
    // - Step 5 broken shot count IS caught on full verify
    const fullRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(fullRes.issues.some((i) => i.code === "invalid-step5-contract")).toBe(true);
    expect(fullRes.issues.some((i) => i.code === "invalid-step4-midjourney-style-parameter")).toBe(false);
    expect(fullRes.issues.some((i) => i.code === "invalid-step4-midjourney-stylize-range")).toBe(true);

    // Prompt body of exactly 1024 chars wrapped in ```text fences must NOT trigger step4-midjourney-prompt-too-long,
    // while negative `stylize：-100` in platform settings MUST trigger invalid-step4-midjourney-stylize-range.
    await fs.outputFile(
      path.join(projectRoot, "04_关键帧生成/00_图片发片提示词总单.md"),
      [
        "# 图片发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=image scene=scene-001 group=group-001 shot=shot-001 keyframe=keyframe-01 -->",
        "### 镜头-001 关键帧 01",
        "",
        "- 镜头组：镜头组-001",
        "- 镜头编号：镜头-001",
        "- 对应分镜：分镜 1",
        "- 关键时刻：进门",
        "",
        "#### 快速导读",
        "",
        "清晨茶馆入口。",
        "",
        "#### 平台执行参数",
        "",
        "- 平台：midjourney",
        "- 版本：--v 8.2",
        "- 画幅：--ar 16:9",
        "- 风格参数：`--style raw`。",
        "- stylize：-100",
        "",
        "#### 中文完整版本",
        "",
        "```text",
        chinese190,
        "```",
        "",
        "#### 可复制提示词",
        "",
        "```text",
        "B".repeat(1024),
        "```",
        "",
        "避免：不要现代电线杆。",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n"),
      "utf8"
    );
    const mjRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 4 });
    expect(mjRes.issues.some((i) => i.code === "invalid-step5-contract")).toBe(false);
    expect(mjRes.issues.some((i) => i.code === "step4-midjourney-prompt-too-long")).toBe(false);
    expect(mjRes.issues.some((i) => i.code === "invalid-step4-midjourney-style-parameter")).toBe(false);
    expect(mjRes.issues.some((i) => i.code === "invalid-step4-midjourney-stylize-range")).toBe(true);
  });

  test("U-033 (verify.ts): fence-aware sectionAfterHeading & copyablePromptBody preserve inner headings and triple backticks inside 4-backtick blocks", async () => {
    const projectRoot = await seedD64Project("avw-u033-verify-fence-");
    const shotDir = path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/00_场总览.md"), "# 场-001\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001\n\n- 观看顺序：1\n- 目标时长：10 秒\n",
      "utf8"
    );

    const trickyPrompt = [
      "镜头1：中景，石桥晨雾。",
      "### 声音要求",
      "保持自然风声，无配乐、无字幕。",
      "```note",
      "保留青石板湿滑质感",
      "```"
    ].join("\n");

    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：桥头晨雾",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "清晨石桥。",
        "",
        "## 三、本段视频提示词片段",
        "",
        "````text",
        trickyPrompt,
        "````",
        ""
      ].join("\n"),
      "utf8"
    );

    await fs.outputFile(
      path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"),
      [
        "# 视频发片提示词总单",
        "",
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "### 镜头 001 视频",
        "",
        "#### 可复制提示词",
        "",
        "````text",
        trickyPrompt,
        "````",
        "",
        "#### 负面约束",
        "",
        "- 不要出现现代玻璃幕墙。",
        "<!-- avw:dispatch:end -->",
        ""
      ].join("\n"),
      "utf8"
    );

    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues.some((i) => i.code === "content-summary-execution-mismatch")).toBe(false);
    expect(
      verified.issues.some(
        (i) => i.code === "content-execution-stale" && i.message.includes("可复制提示词与镜头")
      )
    ).toBe(false);
    expect(verified.issues.some((i) => i.code === "step5-generic-negative-only")).toBe(false);
  });
});
