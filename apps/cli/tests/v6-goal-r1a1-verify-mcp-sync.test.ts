import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import { checkProjectFreshness, diagnoseProject } from "../src/lib/doctor.js";
import { analyzeImpact } from "../src/lib/impact.js";
import { createProject } from "../src/lib/init.js";
import { buildMcpContext } from "../src/lib/mcp/context.js";
import { buildMcpPrompts, renderMcpPrompt } from "../src/lib/mcp/prompts.js";
import { buildMcpResources } from "../src/lib/mcp/resources.js";
import { createAiVideoMcpServer } from "../src/lib/mcp/server.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import { extractDeclaredTokenFileLinks } from "../src/lib/reference-assets.js";
import { syncProject } from "../src/lib/sync.js";
import type { IssueCode } from "../src/lib/types.js";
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

describe("R1-A1 Verify, Prompt Linter, MCP, Doctor, Impact & Sync Regressions", () => {
  test("A2-05, A2-06, A2-07, A2-08, A2-21: dynamic MCP server, ide interpolation, focus args, V6 boundaries, and sanitized config", async () => {
    const base = await makeTempDir("avw-r1a1-mcp-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "mcp-v6-project",
      pack: "official-ai-video",
      ide: "claude-code",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    await syncProject({ repoRoot, projectRoot, ide: "claude-code", pack: "official-ai-video" });

    // 写入带疑似本机绝对路径的 libtv.image_settings，验证脱敏输出
    const fakeLocalPath = ["C:", "Users", "example", "secret.png"].join("\\");
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const existingCfg = await fs.readFile(cfgPath, "utf8");
    const updatedCfg = existingCfg.includes("\nlibtv:")
      ? existingCfg.replace(
          /\nlibtv:\s*\n/u,
          `\nlibtv:\n  image_settings:\n    local_hint: "${fakeLocalPath.replace(/\\/gu, "\\\\")}"\n    short_posix_hint: "/tmp/vault"\n`
        )
      : `${existingCfg}\nlibtv:\n  image_settings:\n    local_hint: "${fakeLocalPath.replace(/\\/gu, "\\\\")}"\n    short_posix_hint: "/tmp/vault"\n`;
    await fs.writeFile(cfgPath, updatedCfg, "utf8");

    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "00_镜头-001.md"),
      "# 镜头 001：初始标题\n\n- 观看顺序：1\n- 目标时长：12 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(groupDir, "镜头-001", "分镜-01.md"),
      "# 分镜-01：开场\n\n## 一、本段正文（画面与动作）\n\n- **画面与动作**：开场镜头。\n\n## 三、视频提示词片段\n\n```text\n镜头1：开场镜头。\n```\n",
      "utf8"
    );

    // A2-05: verificationCommands dynamically uses config.ide ("claude-code")
    const ctx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    expect(ctx.verificationCommands).toContain("ai-video-workflow verify --project <path> --ide claude-code");

    // A2-08: boundaries & resources & prompts point to 03_分镜与镜头/ + content assemble; 边界与交接.md updated MCP row
    expect(ctx.editBoundaries.story).toContain("03_分镜与镜头/");
    expect(ctx.editBoundaries.image).toContain("content assemble");
    expect(ctx.editBoundaries.motion).toContain("content assemble");
    const resources = buildMcpResources(ctx);
    const handoffRes = resources.find((r) => r.uri === "ai-video-workflow://handoff/project")!;
    expect(handoffRes.text).toContain("03_分镜与镜头/");
    expect(handoffRes.text).toContain("content assemble");
    const boundaryDoc = await fs.readFile(path.join(projectRoot, "文档", "智能体工作区", "边界与交接.md"), "utf8");
    expect(boundaryDoc).toContain("review_push");

    // A2-21: project/config resource exposes sanitized project.config.yaml without absolute local paths
    const configRes = resources.find((r) => r.uri === "ai-video-workflow://project/config")!;
    expect(configRes.text).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//u);
    const parsedConfigRes = JSON.parse(configRes.text) as {
      pack: string;
      config: {
        ide: string;
        platforms: { video: { default: string } };
        libtv?: { image_settings?: { local_hint?: string; short_posix_hint?: string } };
      };
    };
    expect(parsedConfigRes.config.ide).toBe("claude-code");
    expect(parsedConfigRes.config.platforms.video.default).toBe("seedance");
    expect(parsedConfigRes.config.libtv?.image_settings?.local_hint).toBe("<redacted-local-path>");
    expect(parsedConfigRes.config.libtv?.image_settings?.short_posix_hint).toBe("<redacted-local-path>");

    // A2-07: all 6 prompts include focus when provided and emit no placeholder when omitted
    const allPrompts = buildMcpPrompts();
    expect(allPrompts).toHaveLength(6);
    for (const prompt of allPrompts) {
      const withFocus = renderMcpPrompt(prompt, { shotId: "shot-001", focus: "检查口音提醒词" });
      expect(withFocus).toContain("检查口音提醒词");
      expect(withFocus).not.toContain("<focus>");
      const withoutFocus = renderMcpPrompt(prompt, { shotId: "shot-001" });
      expect(withoutFocus).not.toContain("<focus>");
      expect(withoutFocus).not.toContain("本次重点关注");
    }

    // A2-06: MCP server dynamically lists & reads newly created and edited shots without restarting
    const server = await createAiVideoMcpServer({
      projectRoot,
      pack: "official-ai-video",
      ide: "claude-code"
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r1a1-mcp-test", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toContain("ai-video-workflow://shots/{shotId}");

      const initialList = await client.listResources();
      expect(initialList.resources.some((r) => r.uri === "ai-video-workflow://shots/shot-001")).toBe(true);
      expect(initialList.resources.some((r) => r.uri === "ai-video-workflow://shots/shot-002")).toBe(false);

      // 动态修改 shot-001 标题并新增 shot-002，不重启 MCP server
      await fs.outputFile(
        path.join(groupDir, "镜头-001", "00_镜头-001.md"),
        "# 镜头 001：动态更新后的标题\n\n- 观看顺序：1\n- 目标时长：12 秒\n",
        "utf8"
      );
      await fs.outputFile(
        path.join(groupDir, "镜头-002", "00_镜头-002.md"),
        "# 镜头 002：热新增镜头\n\n- 观看顺序：2\n- 目标时长：10 秒\n",
        "utf8"
      );
      await fs.outputFile(
        path.join(groupDir, "镜头-002", "分镜-01.md"),
        "# 分镜-01：热新增段\n\n## 一、本段正文（画面与动作）\n\n- **画面与动作**：新增动作。\n\n## 三、视频提示词片段\n\n```text\n镜头1：新增动作。\n```\n",
        "utf8"
      );

      const updatedList = await client.listResources();
      expect(updatedList.resources.some((r) => r.uri === "ai-video-workflow://shots/shot-002")).toBe(true);

      const shot1Read = await client.readResource({ uri: "ai-video-workflow://shots/shot-001" });
      expect((shot1Read.contents[0] as { text?: string }).text).toContain("动态更新后的标题");

      const shot2Read = await client.readResource({ uri: "ai-video-workflow://shots/shot-002" });
      expect((shot2Read.contents[0] as { text?: string }).text).toContain("热新增镜头");

      const indexRead = await client.readResource({ uri: "ai-video-workflow://shots/index" });
      expect((indexRead.contents[0] as { text?: string }).text).toContain("shot-002");

      // Prompt via MCP protocol also receives focus cleanly
      const promptRes = await client.getPrompt({
        name: "revise_video_prompt",
        arguments: { shotId: "shot-002", focus: "放慢推镜节奏" }
      });
      const promptText = (promptRes.messages[0]?.content as { text?: string })?.text ?? "";
      expect(promptText).toContain("放慢推镜节奏");
      expect(promptText).toContain("03_分镜与镜头/");
      expect(promptText).toContain("content assemble");
    } finally {
      await client.close();
    }
  }, 20000);

  test("A2-09 (verify + doctor + impact): single_file_shot passes traceability, appears in freshness, and avoids impact duplicates", async () => {
    const base = await makeTempDir("avw-r1a1-single-vdi-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "single-vdi",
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

    const sceneFile = path.join(projectRoot, "02_世界设定", "场景", "石桥", "00_石桥.md");
    await fs.outputFile(
      sceneFile,
      [
        "# 石桥",
        "- ID：scn-000000000000000000000001",
        "- 需要场景图：是",
        "- 场景图引用：@石桥场景图",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "场景", "茶馆", "00_茶馆.md"),
      [
        "# 茶馆",
        "- ID：scn-000000000000000000000002",
        "- 需要场景图：是",
        "- 场景图引用：@茶馆场景图",
        ""
      ].join("\n"),
      "utf8"
    );
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    const shotFile = path.join(groupDir, "镜头-001.md");
    await fs.outputFile(
      shotFile,
      [
        "# 镜头 001：过桥进茶馆",
        "",
        "- 观看顺序：1",
        "- 目标时长：12 秒",
        "- 参考来源：00_石桥.md",
        "",
        "<!-- avw:manual:start name=自定义负面约束 -->",
        "- 不得出现现代车辆或柏油路面。",
        "<!-- avw:manual:end name=自定义负面约束 -->",
        "",
        "### 分镜 1：石桥独行",
        "- **画面与动作**：沿 @石桥场景图 缓步走过。",
        "",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：桥顶回望",
        "```text",
        "@石桥场景图，清晨石桥薄雾，自然光影。避免：塑料质感。",
        "```",
        "",
        "**视频提示词片段**：",
        "```text",
        "镜头1：远景，走过 @石桥场景图。",
        "```",
        "",
        "### 分镜 2：推门入茶馆",
        "- **画面与动作**：走进 @茶馆场景图 暖光木门。",
        "",
        "#### 关键帧 02",
        "- 对应分镜：分镜 2",
        "- 关键时刻：推开茶馆木门",
        "```text",
        "@茶馆场景图，木门热气茶桌，写实光影。避免：霓虹招牌。",
        "```",
        "",
        "**视频提示词片段**：",
        "```text",
        "镜头2：中景，步入 @茶馆场景图，无配乐、无字幕。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });

    // Verify traceability: keyframe-01 must NOT require @茶馆场景图, keyframe-02 must NOT require @石桥场景图
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues).toEqual([]);
    expect(verified.ok).toBe(true);

    // Doctor freshness: touch 00_石桥.md newer than single-file 镜头-001.md
    const oldMs = new Date(Date.now() - 60_000);
    await fs.utimes(shotFile, oldMs, oldMs);
    const nowMs = new Date();
    await fs.utimes(sceneFile, nowMs, nowMs);
    const freshness = await checkProjectFreshness(projectRoot, { thresholdSeconds: 2 });
    expect(freshness.staleItems.some((item) => item.downstreamPath === "03_分镜与镜头/场-001/镜头组-001/镜头-001.md")).toBe(true);

    // Impact: single-file 镜头-001.md appears ONCE (no duplicates)
    const impact = await analyzeImpact(projectRoot, "石桥");
    const matchingSingleFile = impact.matches.filter((m) => m.relPath === "03_分镜与镜头/场-001/镜头组-001/镜头-001.md");
    expect(matchingSingleFile).toHaveLength(1);
  });

  test("A2-15: prompt-linter supports parenthesized 说话方式, counts V6 [@name](ref:id) slots, and skips migrated legacy files", async () => {
    const base = await makeTempDir("avw-r1a1-linter-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "linter-v6",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "none",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "老陈", "00_老陈.md"),
      [
        "# 老陈",
        "- ID：chr-000000000000000000000001",
        "- 主角色：是",
        "- 三视图引用：@老陈三视图",
        "- **说话方式（语速、口音、口头禅）**：浓重东北口音，语速缓慢。"
      ].join("\n"),
      "utf8"
    );

    // Step 3 内容树使用 V6 实体引用（9 个槽位 > 默认上限 8）+ 含老陈台词但缺口音提醒词
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    const shotDir = path.join(groupDir, "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001：测试\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001：测试\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      [
        "# 镜头-001：方言与槽位检查",
        "",
        "- 观看顺序：1",
        "- 目标时长：10 秒",
        "",
        "<!-- avw:manual:start name=视频提示词前段 -->",
        "参考 [@老陈](ref:chr-000000000000000000000001)、[@甲](ref:scn-000000000000000000000001)、[@乙](ref:scn-000000000000000000000002)、[@丙](ref:prop-000000000000000000000001)、[@丁](ref:prop-000000000000000000000002)、[@戊](ref:prop-000000000000000000000003)、[@己](ref:prop-000000000000000000000004)、[@庚](ref:prop-000000000000000000000005)、[@辛](ref:sty-000000000000000000000001)。",
        "<!-- avw:manual:end name=视频提示词前段 -->"
      ].join("\n"),
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：老陈开口",
        "## 一、本段正文（画面与动作）",
        "- 画面与动作：老陈站在门前开口说话。",
        "## 二、关键帧",
        "无。",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：老陈站在门前开口说道：“快进屋吧。”；无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    // 放一个已迁移的旧版 Step 4 文件（带罗盘词，但 已迁移/ 中已有同名快照）-> 必须跳过
    const legacyRel = "04_关键帧生成/镜头组-001/镜头-099-关键帧-01.md";
    const legacyBody = "# 旧版\n\n## 可复制提示词\n\n```text\n朝东面看去的旧草稿。\n```\n";
    await fs.outputFile(path.join(projectRoot, ...legacyRel.split("/")), legacyBody, "utf8");
    await fs.outputFile(path.join(projectRoot, "已迁移", ...legacyRel.split("/")), legacyBody, "utf8");

    const { config } = await readProjectConfig(projectRoot);
    const lintRes = await lintProjectPrompts({ projectRoot, config });
    const warnCodes = new Set(lintRes.warnings.map((w) => w.code));
    expect(warnCodes.has("dialect-reminder-check")).toBe(true);
    expect(warnCodes.has("prompt-slot-overload")).toBe(true);
    expect(lintRes.warnings.some((w) => w.path === legacyRel)).toBe(false);
  });

  test("A2-16 (=A3-09) & R2-INT-01: verify catches --q and --v 8.2 --stylize 1500, aligns max_shot_seconds (<=120s, 30s default creative cap / 60s custom cap), and isolates --step", async () => {
    const base = await makeTempDir("avw-r1a1-verify-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "verify-v6",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "midjourney",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    // 1) max_shot_seconds: 121 fails project.config.yaml validation; max_shot_seconds: 60 (SW-P1-15) is valid
    const cfgPath = path.join(projectRoot, "project.config.yaml");
    const baseCfg = await fs.readFile(cfgPath, "utf8");
    await fs.writeFile(cfgPath, baseCfg.replace("default: seedance", "default: seedance\n    max_shot_seconds: 121"), "utf8");
    const invalidCfg = await readProjectConfig(projectRoot);
    expect(invalidCfg.config).toBeNull();
    expect(invalidCfg.issues.some((i) => i.code === "invalid-project-config")).toBe(true);

    await fs.writeFile(cfgPath, baseCfg.replace("default: seedance", "default: seedance\n    max_shot_seconds: 60"), "utf8");
    const custom60Cfg = await readProjectConfig(projectRoot);
    expect(custom60Cfg.issues).toEqual([]);
    expect(custom60Cfg.config?.platforms.video.max_shot_seconds).toBe(60);

    // 2) max_shot_seconds: 15 rejects 20s with shot-duration-exceeded (platform cap 15s) and 35s with invalid-shot-duration (30s creative cap); --step 1/2 do not leak Step 3+ errors
    await fs.writeFile(cfgPath, baseCfg.replace("default: seedance", "default: seedance\n    max_shot_seconds: 15"), "utf8");
    const groupDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001");
    const shotDir = path.join(groupDir, "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(groupDir, "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001：超长镜头\n\n- 观看顺序：1\n- 目标时长：35 秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：主段",
        "## 一、本段正文（画面与动作）",
        "- **分镜时长**：35 秒",
        "## 二、关键帧",
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：静止瞬间",
        "```text",
        "Wide shot cinematic wooden room in morning mist --v 8.2 --ar 16:9 --style raw --stylize 1500 --q 2",
        "```",
        "## 三、视频提示词片段",
        "```text",
        "镜头1：清晨木屋，无配乐、无字幕。",
        "```"
      ].join("\n"),
      "utf8"
    );

    // --step 1 & --step 2 must NOT leak Step 3+ content-tree / shot-graph issues
    const step1Res = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 1 });
    expect(step1Res.issues.some((i) => i.code.startsWith("content-") || i.code === "invalid-shot-duration" || i.code === "shot-duration-exceeded")).toBe(false);
    const step2Res = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 2 });
    expect(step2Res.issues.some((i) => i.code.startsWith("content-") || i.code === "invalid-shot-duration" || i.code === "shot-duration-exceeded")).toBe(false);

    // Assemble then corrupt Step 5 execution file so Step 5 is stale while Step 4 is fresh
    await assembleContentTree(projectRoot, { force: true });
    const step4Abs = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    const step5Abs = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");

    // Put `--v 8.2 --ar 16:9 --style raw --stylize 1500` on ONE line + `--q 2` in Step 4 to verify both regex fixes
    const step4Orig = await fs.readFile(step4Abs, "utf8");
    const patchedStep4 = step4Orig.replace(
      /#### 平台执行参数[\s\S]*?(?=\n#### |$)/u,
      "#### 平台执行参数\n\n- 平台：midjourney\n- 参数：--v 8.2 --ar 16:9 --style raw --stylize 1500 --q 2\n"
    );
    await fs.writeFile(step4Abs, patchedStep4, "utf8");

    const fullVerify = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    const fullCodes = new Set(fullVerify.issues.map((i) => i.code));
    expect(fullCodes.has("invalid-step4-midjourney-stylize-range")).toBe(true);
    expect(fullCodes.has("invalid-step4-midjourney-parameter")).toBe(true);
    expect(fullCodes.has("invalid-shot-duration")).toBe(true);
    expect(fullCodes.has("shot-duration-exceeded")).toBe(true);

    // --step 3 must not run checkExecutionFileFreshness; --step 4 must not leak Step 5 execution staleness
    await assembleContentTree(projectRoot, { force: true });
    // Edit shot/segment duration to 25s under max_shot_seconds: 30 -> no duration error
    await fs.writeFile(cfgPath, baseCfg.replace("default: seedance", "default: seedance\n    max_shot_seconds: 30"), "utf8");
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      (await fs.readFile(path.join(shotDir, "00_镜头-001.md"), "utf8")).replace("目标时长：35 秒", "目标时长：25 秒"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      (await fs.readFile(path.join(shotDir, "分镜-01.md"), "utf8")).replace("分镜时长**：35 秒", "分镜时长**：25 秒"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });
    // Make Step 5 stale by deleting it after assemble, then verify --step 3 and --step 4
    await fs.remove(step5Abs);
    const step3Res = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 3 });
    expect(step3Res.issues.some((i) => i.code === "content-execution-stale")).toBe(false);
    expect(step3Res.issues.some((i) => i.code === "invalid-shot-duration" || i.code === "shot-duration-exceeded")).toBe(false);

    const step4Res = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 4 });
    expect(step4Res.issues.some((i) => i.code === "content-execution-stale" && i.path?.startsWith("05_视频生成"))).toBe(false);
  });

  test("A2-18: built CLI `doctor --project <path> --freshness` works without --ide", async () => {
    const base = await makeTempDir("avw-r1a1-doctor-cli-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "doctor-no-ide",
      pack: "official-ai-video",
      ide: "cursor",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await syncProject({ repoRoot, projectRoot, ide: "cursor", pack: "official-ai-video" });

    const { stdout } = await execFileAsync(process.execPath, [
      builtCliEntry,
      "doctor",
      "--project",
      projectRoot,
      "--freshness"
    ]);
    expect(stdout).toContain("# Doctor Report");
    expect(stdout).toContain("Freshness Report");
  });

  test("A2-19: CommonMark <path with spaces>, title suffixes, and percent-encoded relative links pass verify & Step 2 extraction", async () => {
    const base = await makeTempDir("avw-r1a1-links-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "commonmark-links",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    await fs.outputFile(path.join(projectRoot, "02_世界设定", "_媒体", "林青 三视图 v1.png"), Buffer.from("png1"));
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "_媒体", "老街 场景.png"), Buffer.from("png2"));
    await fs.outputFile(path.join(projectRoot, "01_概念策划", "附 件 说明.md"), "# 附件\n", "utf8");

    const roleMd = [
      "# 角色设定",
      "",
      "## 林青",
      "- ID：chr-000000000000000000000001",
      "- 主角色：是",
      '- 三视图引用：@林青三视图 → [林青图](<_媒体/林青 三视图 v1.png> "角色主图")',
      ""
    ].join("\n");
    const sceneMd = [
      "# 场景设定",
      "",
      "## 老街",
      "- ID：scn-000000000000000000000001",
      "- 需要场景图：是",
      `- 场景图引用：@老街场景图 → [老街图](_媒体/${encodeURIComponent("老街 场景.png")})`,
      ""
    ].join("\n");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "角色设定.md"), roleMd, "utf8");
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "场景设定.md"), sceneMd, "utf8");
    await fs.outputFile(
      path.join(projectRoot, "01_概念策划", "故事内核.md"),
      `# 故事内核\n\n- 链接1：[带空格](<./附 件 说明.md> "说明")\n- 链接2：[百分号](./${encodeURIComponent("附 件 说明.md")})\n`,
      "utf8"
    );

    const roleLinks = extractDeclaredTokenFileLinks(roleMd, "02_世界设定/角色设定.md");
    expect(roleLinks.get("@林青三视图")).toBe("02_世界设定/_媒体/林青 三视图 v1.png");
    const sceneLinks = extractDeclaredTokenFileLinks(sceneMd, "02_世界设定/场景设定.md");
    expect(sceneLinks.get("@老街场景图")).toBe("02_世界设定/_媒体/老街 场景.png");

    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 2 });
    expect(verified.issues.filter((i) => i.code === "broken-relative-link")).toEqual([]);
  });

  test("A2-20: every IssueCode in types.ts maps to a dedicated doctor group (zero ## Other) with guidance", async () => {
    const typesContent = await fs.readFile(path.resolve(__dirname, "..", "src", "lib", "types.ts"), "utf8");
    const blockMatch = typesContent.match(/export type IssueCode =([\s\S]*?);/u);
    expect(blockMatch).not.toBeNull();
    const allCodes = [...(blockMatch?.[1] ?? "").matchAll(/"([a-z0-9-]+)"/gu)].map((m) => m[1]!) as IssueCode[];
    expect(allCodes.length).toBeGreaterThan(100);

    for (const code of allCodes) {
      const report = await diagnoseProject({
        issues: [{ code, message: `synthetic issue for ${code}`, path: "test.md" }]
      });
      expect(report, `IssueCode ${code} must not fall into ## Other`).not.toContain("## Other");
      // 必须包含 `- synthetic issue...` 之外的缩进建议行
      const adviceLines = report.split("\n").filter((line) => line.startsWith("  "));
      expect(adviceLines.length, `IssueCode ${code} must provide remediation guidance`).toBeGreaterThanOrEqual(1);
    }
  });

  test("A2-22: impact ignores _媒体/_衔接帧/已迁移/raw/migrated files and propagates V6 ref:<settingId>", async () => {
    const base = await makeTempDir("avw-r1a1-impact-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "impact-v6",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "research"
    });
    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

    const charId = "chr-000000000000000000000099";
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md"),
      [
        "# 林青",
        `- ID：${charId}`,
        "- 主角色：是",
        "- 三视图引用：@林青三视图",
        "- 特色物件：青瓷茶盏",
        ""
      ].join("\n"),
      "utf8"
    );

    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");
    await fs.outputFile(path.join(shotDir, "00_镜头-001.md"), "# 镜头 001：晨茶\n\n- 观看顺序：1\n- 目标时长：10 秒\n", "utf8");
    // 分镜中只写别名与 V6 ref:<id>，不含关键词“青瓷茶盏”
    await fs.outputFile(
      path.join(shotDir, "分镜-01.md"),
      [
        "# 分镜-01：斟茶",
        "## 一、本段正文（画面与动作）",
        `- **画面与动作**：[@阿青](ref:${charId}) 低头斟茶。`,
        "## 三、视频提示词片段",
        "```text",
        `镜头1：[@阿青](ref:${charId}) 低头斟茶，无配乐、无字幕。`,
        "```"
      ].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true });

    // 放噪音文件到 _媒体、_衔接帧、00_前期研究 raw、已迁移快照对应的旧文件 -> 全部应忽略
    await fs.outputFile(path.join(projectRoot, "02_世界设定", "_媒体", "noise.md"), "青瓷茶盏\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "05_视频生成", "_衔接帧", "noise.md"), "青瓷茶盏\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "raw", "raw.md"), "青瓷茶盏\n", "utf8");
    const migratedLegacy = "03_分镜脚本/镜头组-001/镜头-099.md";
    await fs.outputFile(path.join(projectRoot, ...migratedLegacy.split("/")), "青瓷茶盏\n", "utf8");
    await fs.outputFile(path.join(projectRoot, "已迁移", ...migratedLegacy.split("/")), "青瓷茶盏\n", "utf8");

    const result = await analyzeImpact(projectRoot, "青瓷茶盏");
    expect(result.matches.map((m) => m.relPath)).toEqual(["02_世界设定/角色/林青/00_林青.md"]);
    const reviewPaths = result.reviewCandidates.map((r) => r.relPath);
    expect(reviewPaths).toContain("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md");
    expect(reviewPaths).toContain("05_视频生成/00_视频发片提示词总单.md#shot-001");
    expect(reviewPaths.some((p) => p.includes("_媒体") || p.includes("_衔接帧") || p.includes("/raw/") || p === migratedLegacy)).toBe(false);
  });

  test("A3-04 & A3-07: syncCodex/syncCursor copy workflow/; CLAUDE.md has review push; .gitignore upgrades missing entries idempotently", async () => {
    const base = await makeTempDir("avw-r1a1-sync-");
    const projectRoot = await createProject({
      targetRoot: base,
      projectName: "sync-v6",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      startFrom: "script"
    });

    // 模拟老项目既有 .gitignore：带标记但缺 .avw/、**/_媒体/、.tmp/
    const gitignorePath = path.join(projectRoot, ".gitignore");
    await fs.writeFile(
      gitignorePath,
      [
        "custom-output/",
        "",
        "# ai-video-workflow generated and local surfaces",
        "_views/",
        ".obsidian/",
        ""
      ].join("\n"),
      "utf8"
    );

    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    await syncProject({ repoRoot, projectRoot, ide: "cursor", pack: "official-ai-video" });
    await syncProject({ repoRoot, projectRoot, ide: "claude-code", pack: "official-ai-video" });

    // A3-04: Codex & Cursor copy workflow/ (workflow-spec.md, quality-gates.md, indexes/)
    for (const ideDir of [".codex", ".cursor"]) {
      expect(await fs.pathExists(path.join(projectRoot, ideDir, "ai-video-workflow", "workflow", "workflow-spec.md"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, ideDir, "ai-video-workflow", "workflow", "quality-gates.md"))).toBe(true);
      expect(await fs.pathExists(path.join(projectRoot, ideDir, "ai-video-workflow", "workflow", "indexes", "capability-index.md"))).toBe(true);
    }

    // A3-07: CLAUDE.md contains review push + 待返修批注.md
    const claudeMd = await fs.readFile(path.join(projectRoot, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("review push");
    expect(claudeMd).toContain("文档/智能体工作区/待返修批注.md");

    // A3-07: existing .gitignore incrementally gained .avw/, **/_媒体/, .tmp/ and remains idempotent
    const upgradedGitignore = await fs.readFile(gitignorePath, "utf8");
    expect(upgradedGitignore).toContain("custom-output/");
    expect(upgradedGitignore).toContain(".avw/");
    expect(upgradedGitignore).toContain("**/_媒体/");
    expect(upgradedGitignore).toContain(".tmp/");
    expect(upgradedGitignore.split("ai-video-workflow generated and local surfaces").length - 1).toBe(1);

    await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(await fs.readFile(gitignorePath, "utf8")).toBe(upgradedGitignore);
  });
});
