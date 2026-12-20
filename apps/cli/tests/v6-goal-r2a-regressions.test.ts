import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { parseSingleFileShot } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import {
  extractMarkdownFields,
  pushReviewBatch,
  ReviewQueueError
} from "../src/lib/review-queue.js";
import { ensureProjectGitignore, syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const builtCliEntry = path.resolve(__dirname, "..", "dist", "index.js");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

describe("AVW V6 Round 2 R2-A Regressions (R2-INT-01, D1-06, D2-01, D2-04, D2-06)", () => {
  test("R2-INT-01: project.config.yaml allows max_shot_seconds up to 120 (e.g. 60s) and verifyContentTree/Step 5 align with configured >30s cap", async () => {
    const base = await makeTempDir("avw-r2a-duration60-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "custom-60s-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const baseCfg = await fs.readFile(cfgPath, "utf8");
    await fs.writeFile(
      cfgPath,
      baseCfg.replace("default: seedance", "default: seedance\n    max_shot_seconds: 60"),
      "utf8"
    );
    const parsedCfg = await readProjectConfig(projectRoot);
    expect(parsedCfg.issues).toEqual([]);
    expect(parsedCfg.config?.platforms.video.max_shot_seconds).toBe(60);

    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    const shotDir = path.join(groupDir, "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头 001：自定义长镜",
        "",
        "- 观看顺序：1",
        "- 目标时长：45 秒",
        "",
        "<!-- avw:manual:start name=自定义负面约束 -->",
        "- 不得出现现代广告牌。",
        "<!-- avw:manual:end name=自定义负面约束 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：长镜头段",
        "## 一、本段正文（画面与动作）",
        "- **分镜时长**：45 秒",
        "- **画面与动作**：沿山道缓行。",
        "## 二、关键帧",
        "无。",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：远景慢推，山道薄雾，无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    const assembled45 = await assembleContentTree(projectRoot, { force: true });
    expect(assembled45.issues.filter((i) => i.code === "shot-duration-exceeded")).toEqual([]);
    const verified45 = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(
      verified45.issues.filter((i) => i.code === "invalid-shot-duration" || i.code === "shot-duration-exceeded")
    ).toEqual([]);

    // 超过 60s（61 秒）必须被拦截
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      (await fs.readFile(path.join(shotDir, "00_镜头-001.md"), "utf8")).replace("目标时长：45 秒", "目标时长：61 秒"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      (await fs.readFile(path.join(shotDir, "分镜-01.md"), "utf8")).replace("分镜时长**：45 秒", "分镜时长**：61 秒"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });
    const verified61 = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    const codes61 = new Set(verified61.issues.map((i) => i.code));
    expect(codes61.has("invalid-shot-duration")).toBe(true);
    expect(codes61.has("shot-duration-exceeded")).toBe(true);

    // 超过 schema 上限 120s（121 秒）仍被 project.config.yaml 拒绝
    await fs.writeFile(
      cfgPath,
      baseCfg.replace("default: seedance", "default: seedance\n    max_shot_seconds: 121"),
      "utf8"
    );
    const parsed121 = await readProjectConfig(projectRoot);
    expect(parsed121.config).toBeNull();
    expect(parsed121.issues.some((i) => i.code === "invalid-project-config")).toBe(true);
  });

  test("D1-06: extractMarkdownFields and review diff ignore 3-state avw HTML comments and never leak <!-- avw fields", async () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const hashC = "c".repeat(64);
    const markdown = [
      "# 镜头-001-关键帧-01",
      "",
      "## 可复制提示词",
      `<!-- avw:auto:hash=${hashA} mode=manual-locked base=${hashB} -->`,
      "```text",
      "清晨石桥薄雾，自然光影。避免：塑料质感。",
      "```",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      `<!-- avw:auto:hash=${hashC} -->`,
      "- **镜头编号**：shot-001",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "- **画面基调**：柔和清晨冷暖对比",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- 普通注释: 不应被当作字段 -->"
    ].join("\n");

    const fields = extractMarkdownFields(markdown);
    expect(fields.some((f) => f.fieldLabel.includes("<!--") || f.fieldKey.includes("<!--"))).toBe(false);
    expect(fields.some((f) => f.fieldLabel.includes("avw") || f.value.includes("avw:auto:hash="))).toBe(false);
    expect(fields.some((f) => f.fieldLabel.includes("普通注释"))).toBe(false);
    expect(fields.some((f) => f.fieldLabel.includes("镜头编号") && f.value === "shot-001")).toBe(true);
    expect(fields.some((f) => f.fieldLabel.includes("画面基调"))).toBe(true);

    // 端到端 review push：修改带三态头的正式 Step 4 文件，确认 diffFields 零 <!-- avw 泄漏
    const base = await makeTempDir("avw-r2a-d106-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "d106-review",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    const step4Rel = "04_关键帧生成/00_图片发片提示词总单.md";
    const step4Abs = path.join(projectRoot, ...step4Rel.split("/"));
    await fs.outputFile(
      step4Abs,
      [
        "# 镜头-001-关键帧-01",
        "",
        "## 可复制提示词",
        `<!-- avw:auto:hash=${hashA} mode=manual-locked base=${hashB} -->`,
        "```text",
        "修订后的清晨石桥画面。避免：过度锐化。",
        "```"
      ].join("\n"),
      "utf8"
    );
    const pushed = await pushReviewBatch({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex",
      title: "锁定关键帧提示词",
      summary: "验证三态注释头不泄漏进审阅字段"
    });
    const changed = pushed.batch.files.find((f) => f.relPath === step4Rel);
    expect(changed).toBeDefined();
    expect(changed?.fieldDiffs.length).toBeGreaterThan(0);
    for (const field of changed?.fieldDiffs ?? []) {
      expect(field.fieldLabel).not.toContain("<!--");
      expect(field.fieldLabel).not.toContain("avw");
      expect(field.fieldKey).not.toContain("<!--");
    }
  });

  test("D2-01: single_file_shot multi-segment/multi-keyframe never swallows video prompt code block into Step 4 copyablePrompt", async () => {
    const singleFileMarkdown = [
      "# 镜头 001：雨巷重逢",
      "",
      "- 观看顺序：1",
      "- 目标时长：14 秒",
      "",
      "<!-- avw:manual:start name=自定义负面约束 -->",
      "- 不得出现现代霓虹招牌。",
      "<!-- avw:manual:end name=自定义负面约束 -->",
      "",
      "### 分镜 1：石桥独行",
      "- **景别与视角**：远景平视",
      "- **画面与动作**：沿 @石桥场景图 缓步走过。",
      "",
      "#### 关键帧 01",
      "- 对应分镜：分镜 1",
      "- 关键时刻：桥顶回望",
      "```text",
      "@石桥场景图，清晨石桥薄雾，写实光影。避免：塑料质感。",
      "```",
      "",
      "**视频提示词片段**：",
      "```text",
      "镜头1：远景缓推，人物走过 @石桥场景图，雨滴敲打石板。",
      "```",
      "",
      "### 分镜 2：推门入茶馆",
      "- **景别与视角**：中景跟拍",
      "- **画面与动作**：推开 @茶馆场景图 木门，室内热气迎面而来。",
      "",
      "#### 关键帧 02",
      "- 对应分镜：分镜 2",
      "- 关键时刻：手搭木门铜环",
      "```text",
      "@茶馆场景图，中文完整版木门与茶桌暖光。避免：霓虹灯。",
      "```",
      "```text",
      "Warm wooden teahouse doorway in morning mist, natural film still. Avoid: neon.",
      "```",
      "",
      "#### 关键帧 03",
      "- 对应分镜：分镜 2",
      "- 关键时刻：步入大堂落座",
      "```text",
      "@茶馆场景图，窗边木桌热茶升腾。避免：塑料杯。",
      "```",
      "",
      "#### 视频提示词片段",
      "```text",
      "镜头2：中景跟拍推开 @茶馆场景图 木门并落座，无配乐、无字幕。",
      "```",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "写实胶片质感，无配乐、无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->"
    ].join("\n");

    const parsed = parseSingleFileShot("03_分镜与镜头/场-001/镜头组-001/镜头-001.md", singleFileMarkdown, "shot-001");
    expect(parsed.storyboards).toHaveLength(2);

    const seg1 = parsed.storyboards[0]!.document;
    expect(seg1.keyframes).toHaveLength(1);
    expect(seg1.keyframes[0]!.prompt).toContain("@石桥场景图，清晨石桥薄雾");
    expect(seg1.keyframes[0]!.copyablePrompt).toBeNull();
    expect(seg1.keyframes[0]!.raw).not.toContain("镜头1：");
    expect(seg1.videoPromptSegment).toContain("镜头1：远景缓推");

    const seg2 = parsed.storyboards[1]!.document;
    expect(seg2.keyframes).toHaveLength(2);
    expect(seg2.keyframes[0]!.prompt).toContain("中文完整版木门与茶桌暖光");
    expect(seg2.keyframes[0]!.copyablePrompt).toContain("Warm wooden teahouse doorway");
    expect(seg2.keyframes[1]!.prompt).toContain("窗边木桌热茶升腾");
    expect(seg2.keyframes[1]!.copyablePrompt).toBeNull();
    expect(seg2.keyframes[1]!.raw).not.toContain("镜头2：");
    expect(seg2.videoPromptSegment).toContain("镜头2：中景跟拍");
    expect(seg2.raw).not.toContain("写实胶片质感");

    // 端到端 assembleContentTree 验证 Step 4 可复制提示词绝不含视频提示词
    const base = await makeTempDir("avw-r2a-single-kf-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "single-file-kf",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    await fs.writeFile(
      cfgPath,
      (await fs.readFile(cfgPath, "utf8")).replace(
        "  enhanced_flow:\n    enabled: true",
        "  enhanced_flow:\n    enabled: true\n  single_file_shot: true"
      ),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "场景", "石桥", "00_石桥.md"),
      [
        "# 石桥",
        "- ID：scn-000000000000000000000001",
        "- 需要场景图：是",
        "- 场景图引用：@石桥场景图"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "场景", "茶馆", "00_茶馆.md"),
      [
        "# 茶馆",
        "- ID：scn-000000000000000000000002",
        "- 需要场景图：是",
        "- 场景图引用：@茶馆场景图"
      ].join("\n"),
      "utf8"
    );
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "镜头-001.md"), singleFileMarkdown, "utf8");

    await assembleContentTree(projectRoot, { force: true });

    const step4Sheet = await fs.readFile(
      path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"),
      "utf8"
    );
    const kf1 = step4Sheet.match(/<!-- avw:dispatch:start [^>]*shot=shot-001 keyframe=keyframe-01 -->[\s\S]*?<!-- avw:dispatch:end -->/u)?.[0] ?? "";
    const kf1Copyable = kf1.match(/#### 可复制提示词[\s\S]*?(?=\n#### |$)/u)?.[0] ?? "";
    expect(kf1Copyable).toContain("@石桥场景图，清晨石桥薄雾");
    expect(kf1Copyable).not.toContain("镜头1：");

    const kf3 = step4Sheet.match(/<!-- avw:dispatch:start [^>]*shot=shot-001 keyframe=keyframe-03 -->[\s\S]*?<!-- avw:dispatch:end -->/u)?.[0] ?? "";
    const kf3Copyable = kf3.match(/#### 可复制提示词[\s\S]*?(?=\n#### |$)/u)?.[0] ?? "";
    expect(kf3Copyable).toContain("@茶馆场景图，窗边木桌热茶升腾");
    expect(kf3Copyable).not.toContain("镜头2：");
  });

  test("D2-04: MCP review_push, pushReviewBatch, and CLI review push all reject whitespace-only title or summary", async () => {
    const base = await makeTempDir("avw-r2a-blank-review-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "blank-review-push",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    // 1) pushReviewBatch direct API
    await expect(
      pushReviewBatch({ projectRoot, title: "   ", summary: "有效摘要" })
    ).rejects.toThrow(ReviewQueueError);
    await expect(
      pushReviewBatch({ projectRoot, title: "有效标题", summary: "\t\n  " })
    ).rejects.toThrow(ReviewQueueError);

    // 2) MCP review_push tool over in-memory transport
    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "codex"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r2a-blank-test", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const blankTitleRes = await client.callTool({
        name: "review_push",
        arguments: { title: "   ", summary: "有效摘要" }
      });
      expect(blankTitleRes.isError).toBe(true);

      const blankSummaryRes = await client.callTool({
        name: "review_push",
        arguments: { title: "有效标题", summary: " \t\n " }
      });
      expect(blankSummaryRes.isError).toBe(true);
    } finally {
      await client.close();
    }

    // 3) Built CLI `review push` rejects whitespace-only --title / --summary with non-zero exit code
    if (await fs.pathExists(builtCliEntry)) {
      await expect(
        execFileAsync(process.execPath, [
          builtCliEntry,
          "review",
          "push",
          "--project",
          projectRoot,
          "--title",
          "   ",
          "--summary",
          "有效摘要"
        ])
      ).rejects.toThrow();
      await expect(
        execFileAsync(process.execPath, [
          builtCliEntry,
          "review",
          "push",
          "--project",
          projectRoot,
          "--title",
          "有效标题",
          "--summary",
          "   "
        ])
      ).rejects.toThrow();
    }
  }, 20000);

  test("D2-06: ensureProjectGitignore preserves CRLF vs LF line endings without mixing EOL", async () => {
    // 1) Existing CRLF .gitignore with marker (missing entries) -> upgraded output stays 100% CRLF
    const crlfDir = await makeTempDir("avw-r2a-gitignore-crlf-");
    const crlfGitignore = path.join(crlfDir, ".gitignore");
    await fs.writeFile(
      crlfGitignore,
      [
        "custom-cache/",
        "",
        "# ai-video-workflow generated and local surfaces",
        "_views/",
        ".obsidian/",
        ""
      ].join("\r\n"),
      "utf8"
    );
    await ensureProjectGitignore(crlfDir);
    const upgradedCrlf = await fs.readFile(crlfGitignore, "utf8");
    expect(upgradedCrlf).toContain(".avw/\r\n");
    expect(upgradedCrlf).toContain("**/_媒体/\r\n");
    expect(upgradedCrlf).toContain(".tmp/\r\n");
    // Must have ZERO bare LF (every \n is preceded by \r)
    expect(upgradedCrlf.replace(/\r\n/gu, "")).not.toContain("\n");

    // 2) Existing CRLF .gitignore without marker -> appended block stays 100% CRLF
    const crlfFreshDir = await makeTempDir("avw-r2a-gitignore-crlf-nomarker-");
    const crlfFreshGitignore = path.join(crlfFreshDir, ".gitignore");
    await fs.writeFile(crlfFreshGitignore, "dist/\r\nnode_modules/\r\n", "utf8");
    await ensureProjectGitignore(crlfFreshDir);
    const appendedCrlf = await fs.readFile(crlfFreshGitignore, "utf8");
    expect(appendedCrlf).toContain("# ai-video-workflow generated and local surfaces\r\n");
    expect(appendedCrlf).toContain(".avw/\r\n");
    expect(appendedCrlf.replace(/\r\n/gu, "")).not.toContain("\n");

    // 3) Existing LF .gitignore with marker (missing entries) -> stays 100% LF
    const lfDir = await makeTempDir("avw-r2a-gitignore-lf-");
    const lfGitignore = path.join(lfDir, ".gitignore");
    await fs.writeFile(
      lfGitignore,
      ["custom-cache/", "", "# ai-video-workflow generated and local surfaces", "_views/", ""].join("\n"),
      "utf8"
    );
    await ensureProjectGitignore(lfDir);
    const upgradedLf = await fs.readFile(lfGitignore, "utf8");
    expect(upgradedLf).toContain(".avw/\n");
    expect(upgradedLf).not.toContain("\r\n");
  });
});
