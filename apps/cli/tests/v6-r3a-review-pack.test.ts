import { execFile } from "node:child_process";
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { buildContentTree } from "../src/lib/content-tree.js";
import { assembleContentTree, shotReferenceAssets } from "../src/lib/content-assemble.js";
import { createProject } from "../src/lib/init.js";
import { buildMcpContext } from "../src/lib/mcp/context.js";
import { buildMcpPrompts } from "../src/lib/mcp/prompts.js";
import { buildMcpResources } from "../src/lib/mcp/resources.js";
import { extractBoundReferenceAssetsWithEntityRefs, extractReferenceAssets } from "../src/lib/reference-assets.js";
import {
  acceptReviewFiles,
  AVW_REVIEW_LOCK_REL_PATH,
  detectUnpushedChanges,
  diffAgainstReviewBaseline,
  diffMarkdownFields,
  extractShotIdFromTrackedRelPath,
  initOrReadReviewBaseline,
  listExternalReviewBatches,
  listTrackedFormalFiles,
  MAX_REVIEW_TEXT_BYTES,
  pushReviewBatch,
  revertReviewFiles,
  UNPUSHED_BATCH_ID
} from "../src/lib/review-queue.js";
import { verifyProject } from "../src/lib/verify.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeProject(name = "v6-r3a-demo", startFrom: "research" | "script" = "research"): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "avw-v6-r3a-"));
  tempRoots.push(root);
  return createProject({
    targetRoot: root,
    projectName: name,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom
  });
}

describe("V6-R3A CLI & Pack 集中审核与基线治理", () => {
  test("F-P1-01: verifyProject 忽略 .cranefilm/ 且 .gitignore 包含 .cranefilm/", async () => {
    const projectRoot = await makeProject("fp101", "research");
    // 在 Step 0 与 Step 2 写入合法相对链接，建基线后 verify 必须 0 误报
    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001"));
    await fs.writeFile(
      path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "source-card.md"),
      "# 来源卡片\n\n测试来源正文。\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "00_前期研究", "01_资料索引.md"),
      "# 资料索引\n\n- [来源卡片](_资料库/SRC-0001/source-card.md)\n",
      "utf8"
    );
    await fs.ensureDir(path.join(projectRoot, "02_世界设定", "_媒体"));
    await fs.writeFile(path.join(projectRoot, "02_世界设定", "_媒体", "ref.png"), "png-placeholder", "utf8");
    await fs.writeFile(
      path.join(projectRoot, "02_世界设定", "角色设定.md"),
      "# 角色设定\n\n- 参考图：[角色图](_媒体/ref.png)\n",
      "utf8"
    );

    await pushReviewBatch({
      projectRoot,
      title: "补充来源卡片与设定图链接",
      summary: "新增 Step 0 与 Step 2 相对链接"
    });

    const verifyRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifyRes.issues).toEqual([]);
    expect(verifyRes.ok).toBe(true);

    const gitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain(".cranefilm/");
  });

  test("F-P1-03: createProject 自动建基线、首改可直接推审、无基线旧项目首推给出显式告警、文档与 MCP 契约同步", async () => {
    const projectRoot = await makeProject("fp103-auto", "script");
    expect(await fs.pathExists(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"))).toBe(true);

    // 外部 AI 首轮直接改稿
    const corePath = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const coreBefore = await fs.readFile(corePath, "utf8");
    await fs.writeFile(corePath, `${coreBefore}\n## 首轮外部改稿\n\n增加雨夜重逢冲突。\n`, "utf8");

    const unpushed = await detectUnpushedChanges(projectRoot);
    expect(unpushed?.files.some((f) => f.relPath === "01_概念策划/故事内核.md")).toBe(true);

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "首轮完善故事内核",
      summary: "在故事内核补充雨夜重逢冲突"
    });
    expect(pushed.baselineInitialized).toBe(false);
    expect(pushed.warning).toBeUndefined();
    expect(pushed.batch.status).toBe("pending");
    expect(pushed.batch.files.some((f) => f.relPath === "01_概念策划/故事内核.md")).toBe(true);

    const verifyRes = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifyRes.issues).toEqual([]);

    // 存量无基线项目直接推审：显式告警而非静默成功
    await fs.remove(path.join(projectRoot, ".cranefilm"));
    const cliDist = path.resolve(__dirname, "..", "dist", "index.js");
    expect(await fs.pathExists(cliDist)).toBe(true);
    const cliRes = await execFileAsync(process.execPath, [
      cliDist,
      "review",
      "push",
      "--project",
      projectRoot,
      "--title",
      "老项目首次推送",
      "--summary",
      "验证无基线告警",
      "--json"
    ]);
    const parsedCli = JSON.parse(cliRes.stdout) as { baselineInitialized: boolean; warning?: string };
    expect(parsedCli.baselineInitialized).toBe(true);
    expect(parsedCli.warning).toContain("尚未建立审阅基线");

    // 核验 Pack、工作区文档与 MCP 上下文同步
    const longform = await fs.readFile(path.join(repoRoot, "packs", "official-ai-video", "skills-longform", "film-workflow.md"), "utf8");
    const skill = await fs.readFile(path.join(repoRoot, "packs", "official-ai-video", "skills", "film-workflow", "SKILL.md"), "utf8");
    expect(longform).toContain("严禁改稿后再建基线");
    expect(longform).toContain("待返修批注.md");
    expect(skill).toContain("严禁改稿后才初始化");
    expect(skill).toContain("review_push");

    const agentsMd = await fs.readFile(path.join(projectRoot, "AGENTS.md"), "utf8");
    const handoffDoc = await fs.readFile(path.join(projectRoot, "文档", "智能体工作区", "边界与交接.md"), "utf8");
    expect(agentsMd).toContain("review push");
    expect(agentsMd).toContain("待返修批注.md");
    expect(agentsMd).toContain(".cranefilm/shot-overrides.json");
    expect(handoffDoc).toContain("review push");
    expect(handoffDoc).toContain("待返修批注.md");
    expect(handoffDoc).toContain(".cranefilm/shot-overrides.json");

    const mcpCtx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const mcpPrompts = buildMcpPrompts();
    const mcpResources = buildMcpResources(mcpCtx);
    expect(mcpCtx.editBoundaries.review).toContain("review_push");
    expect(JSON.stringify(mcpPrompts)).toContain("待返修批注.md");
    expect(JSON.stringify(mcpResources)).toContain("review_push");
  });

  test("F-P1-04: 跨进程锁与陈旧锁恢复、队列 batchId 校验、runProjectChecks 异常透出与基线损坏报错", async () => {
    const projectRoot = await makeProject("fp104", "script");

    // 1. 陈旧锁（已死 PID + 过期 mtime）应自动恢复
    const lockAbs = path.join(projectRoot, ...AVW_REVIEW_LOCK_REL_PATH.split("/"));
    await fs.writeJson(lockAbs, { pid: 99999999, token: "dead-token", createdAt: new Date(0).toISOString() });
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(lockAbs, past, past);

    const corePath = path.join(projectRoot, "01_概念策划", "故事内核.md");
    const origCore = await fs.readFile(corePath, "utf8");
    await fs.writeFile(corePath, `${origCore}\n并发测试行。\n`, "utf8");

    // 2. 并发执行推送与扫描不得抛锁错误或损坏文件
    const [push1, push2] = await Promise.all([
      pushReviewBatch({ projectRoot, title: "并发批次 1", summary: "测试并发安全" }),
      detectUnpushedChanges(projectRoot, { includeChecks: false })
    ]);
    expect(push1.batch.batchId).toBeTruthy();
    expect(push2 === null || push2.batchId === UNPUSHED_BATCH_ID).toBe(true);
    expect(await fs.pathExists(lockAbs)).toBe(false);

    // 3. listExternalReviewBatches 拦截伪造 batchId 与 __unpushed__ 冒名文件
    const queueDir = path.join(projectRoot, ".cranefilm", "review-queue");
    await fs.writeJson(path.join(queueDir, "spoofed.json"), {
      ...push1.batch,
      batchId: "other-batch-id"
    });
    await fs.writeJson(path.join(queueDir, `${UNPUSHED_BATCH_ID}.json`), {
      ...push1.batch,
      batchId: UNPUSHED_BATCH_ID
    });
    const listed = await listExternalReviewBatches(projectRoot);
    expect(listed.some((b) => b.batchId === "other-batch-id")).toBe(false);
    expect(listed.some((b) => b.batchId === UNPUSHED_BATCH_ID)).toBe(false);
    expect(listed.some((b) => b.batchId === push1.batch.batchId)).toBe(true);

    // 4. 损坏的 manifest.json 必须显式抛错，绝不静默返回空
    await fs.writeFile(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"), "{broken json", "utf8");
    await expect(diffAgainstReviewBaseline(projectRoot)).rejects.toThrow();
  });

  test("F-P1-05: 补齐 6 类正式文件、跳过任意隐藏目录、大文件截断、二进制检测与同哈希重命名配对", async () => {
    const projectRoot = await makeProject("fp105", "research");

    // 6 类新增/修改
    const srcCardRel = "00_前期研究/_资料库/SRC-0001/source-card.md";
    const pkgMatRel = "06_执行计划/包装物料/片名花字.md";
    const step3IdxRel = "03_分镜与镜头/00_镜头总表.md";
    const upperMdRel = "01_概念策划/UPPER_NOTE.MD";
    const deviationsRel = "deviations.yaml";
    const configRel = "project.config.yaml";

    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001"));
    await fs.writeFile(path.join(projectRoot, ...srcCardRel.split("/")), "# 来源卡片\n\n事实摘录。\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "raw"));
    await fs.writeFile(path.join(projectRoot, "00_前期研究", "_资料库", "SRC-0001", "raw", "dump.md"), "raw dump", "utf8");
    await fs.ensureDir(path.join(projectRoot, "06_执行计划", "包装物料"));
    await fs.writeFile(path.join(projectRoot, ...pkgMatRel.split("/")), "# 片名花字\n\n主标题。\n", "utf8");
    await fs.writeFile(
      path.join(projectRoot, ...step3IdxRel.split("/")),
      `${await fs.readFile(path.join(projectRoot, ...step3IdxRel.split("/")), "utf8")}\n补充索引说明。\n`,
      "utf8"
    );
    await fs.writeFile(path.join(projectRoot, "01_概念策划", "UPPER_NOTE.MD"), "# 大写扩展名\n\n正文。\n", "utf8");
    await fs.writeFile(path.join(projectRoot, deviationsRel), "mode: standard\ndeviations: []\n", "utf8");
    await fs.writeFile(
      path.join(projectRoot, configRel),
      `${await fs.readFile(path.join(projectRoot, configRel), "utf8")}# config comment\n`,
      "utf8"
    );

    // 隐藏目录必须被跳过
    await fs.ensureDir(path.join(projectRoot, "03_分镜与镜头", ".hidden-cache"));
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", ".hidden-cache", "temp.md"), "# hidden\n", "utf8");
    await fs.ensureDir(path.join(projectRoot, "00_前期研究", "_资料库", ".secret"));
    await fs.writeFile(path.join(projectRoot, "00_前期研究", "_资料库", ".secret", "hidden.md"), "# hidden\n", "utf8");

    // 同哈希重命名配对（删除 01_概念策划/01_自由抽卡沙盒.md -> 移为 01_概念策划/01_自由抽卡沙盒_备份.md）
    const oldRel = "01_概念策划/01_自由抽卡沙盒.md";
    const newRel = "01_概念策划/01_自由抽卡沙盒_备份.md";
    const oldBytes = await fs.readFile(path.join(projectRoot, ...oldRel.split("/")));
    await fs.unlink(path.join(projectRoot, ...oldRel.split("/")));
    await fs.writeFile(path.join(projectRoot, ...newRel.split("/")), oldBytes);

    // 二进制伪 .md 与超大 .md
    const binaryRel = "01_概念策划/伪造二进制.md";
    await fs.writeFile(path.join(projectRoot, ...binaryRel.split("/")), Buffer.from([0x23, 0x20, 0x00, 0x01, 0x02]));
    const largeRel = "01_概念策划/超大草稿.md";
    await fs.writeFile(path.join(projectRoot, ...largeRel.split("/")), `# 超大\n\n${"甲".repeat(MAX_REVIEW_TEXT_BYTES + 200)}`, "utf8");

    const tracked = await listTrackedFormalFiles(projectRoot);
    expect(tracked).toEqual(expect.arrayContaining([srcCardRel, pkgMatRel, step3IdxRel, upperMdRel, deviationsRel, configRel]));
    expect(tracked).not.toContain("03_分镜与镜头/.hidden-cache/temp.md");
    expect(tracked).not.toContain("00_前期研究/_资料库/.secret/hidden.md");
    expect(tracked).not.toContain("00_前期研究/_资料库/SRC-0001/raw/dump.md");

    const diffs = await diffAgainstReviewBaseline(projectRoot);
    const diffMap = new Map(diffs.map((d) => [d.relPath, d]));
    expect(diffMap.has(srcCardRel)).toBe(true);
    expect(diffMap.has(pkgMatRel)).toBe(true);
    expect(diffMap.has(step3IdxRel)).toBe(true);
    expect(diffMap.has(upperMdRel)).toBe(true);
    expect(diffMap.has(deviationsRel)).toBe(true);
    expect(diffMap.has(configRel)).toBe(true);

    // 重命名配对标注
    expect(diffMap.get(oldRel)?.renamedTo).toBe(newRel);
    expect(diffMap.get(newRel)?.renamedFrom).toBe(oldRel);
    expect(diffMap.get(newRel)?.groupNote).toContain(oldRel);

    // 二进制与大文件安全拦截
    expect(diffMap.get(binaryRel)?.fieldDiffs[0]?.fieldKey).toBe("binary-file");
    const largeDiff = diffMap.get(largeRel);
    expect(largeDiff?.fieldDiffs[0]?.fieldKey).toBe("large-file");
    expect((largeDiff?.fieldDiffs[0]?.after.length ?? 0)).toBeLessThan(10_000);
  });

  test("F-P1-07: 支持无后缀二合一 ref: 引用、@xxx风格图 与通用 @xxx参考图 独立分类", async () => {
    const assets = extractReferenceAssets("使用 @水墨风格图、@茶壶参考图、@镜头006尾帧_同帧参考图", { step: 4 });
    expect(assets.find((a) => a.token === "@水墨风格图")?.kind).toBe("style-image");
    expect(assets.find((a) => a.token === "@茶壶参考图")?.kind).toBe("reference-image");
    expect(assets.find((a) => a.token === "@镜头006尾帧_同帧参考图")?.kind).toBe("scene-image");

    const withRefs = extractBoundReferenceAssetsWithEntityRefs(
      "镜头参考 [@老陈](ref:chr-001)、[@水墨画风](ref:sty-001)、[@老陈三视图](ref:chr-001) 与 @茶壶参考图（不绑定 [@反派](ref:chr-002)），跳转到 [镜头 002](ref:shot-002)。",
      { step: 5, excludeSections: true }
    );
    expect(withRefs.map((r) => r.token)).toEqual(["@老陈三视图", "@茶壶参考图", "@老陈", "@水墨画风"]);
    expect(withRefs.find((r) => r.token === "@老陈")?.kind).toBe("character-triview");
    expect(withRefs.find((r) => r.token === "@水墨画风")?.kind).toBe("style-image");
    expect(withRefs.find((r) => r.token === "@茶壶参考图")?.kind).toBe("reference-image");

    const projectRoot = await makeProject("fp107-tree", "script");
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001：测试\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
      "# 镜头组-001：测试\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "00_镜头-001.md"),
      "# 镜头 001：测试\n\n- 观看顺序：1\n- 目标时长：10秒\n\n<!-- avw:manual:start name=视频提示词前段 -->\n采用 [@阿远](ref:chr-101) 与 @水墨风格图 与 @青瓷杯参考图。\n<!-- avw:manual:end name=视频提示词前段 -->\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      "# 分镜-01\n\n## 一、本段正文\n\n- 景别与视角：近景。\n\n## 二、关键帧\n\n#### 关键帧 01\n\n- 对应分镜：分镜 1\n- 关键时刻：开场\n\n```text\nClose-up shot.\n```\n\n## 三、视频提示词\n\n```text\n镜头1：近景，无配乐、无字幕。\n```\n",
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const tree = await buildContentTree(projectRoot);
    const shot = tree.shots[0]!;
    const shotAssets = shotReferenceAssets(shot);
    expect(shotAssets.map((a) => [a.token, a.kind])).toEqual([
      ["@水墨风格图", "style-image"],
      ["@青瓷杯参考图", "reference-image"],
      ["@阿远", "character-triview"]
    ]);
  });

  test("F-P2-01 & F-P2-04: 纯 BOM/CRLF 转换不产生假全文差异卡，且 includeChecks: false 跳过体检", async () => {
    const projectRoot = await makeProject("fp201-fp204", "script");
    const coreRel = "01_概念策划/故事内核.md";
    const coreAbs = path.join(projectRoot, ...coreRel.split("/"));
    const orig = await fs.readFile(coreAbs, "utf8");

    // 纯 LF -> CRLF + UTF-8 BOM
    const bomCrlf = `\uFEFF${orig.replace(/\r?\n/gu, "\r\n")}`;
    await fs.writeFile(coreAbs, bomCrlf, "utf8");
    expect(await diffAgainstReviewBaseline(projectRoot)).toEqual([]);
    expect(await detectUnpushedChanges(projectRoot, { includeChecks: false })).toBeNull();

    const directDiffs = diffMarkdownFields(orig, bomCrlf);
    expect(directDiffs.some((d) => d.fieldKey === "document")).toBe(false);
    expect(directDiffs[0]?.fieldKey).toBe("format:encoding-eol");

    // 真实修改正文后，includeChecks: false 跳过 verify/lint/freshness 但仍捕获文件改动
    await fs.writeFile(coreAbs, `${orig}\n新增真实正文改动。\n`, "utf8");
    const fastUnpushed = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    expect(fastUnpushed).not.toBeNull();
    expect(fastUnpushed?.files.some((f) => f.relPath === coreRel)).toBe(true);
    expect(fastUnpushed?.checks).toEqual({
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: []
    });

    // 撤销与保留均可正常工作
    const kept = await acceptReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: [coreRel] });
    expect(kept.acceptedRelPaths).toEqual([coreRel]);
    expect(await detectUnpushedChanges(projectRoot, { includeChecks: false })).toBeNull();
    // 撤销验证（再次改后撤销）
    await fs.writeFile(coreAbs, `${orig}\n待撤销改稿。\n`, "utf8");
    const reverted = await revertReviewFiles(projectRoot, { batchId: UNPUSHED_BATCH_ID, relPaths: [coreRel] });
    expect(reverted.revertedRelPaths).toEqual([coreRel]);
    expect(await detectUnpushedChanges(projectRoot, { includeChecks: false })).toBeNull();
  });

  test("F-P1-03(source): Pack 双层技能、工作区入口与 MCP 契约同步推审与锁定规则（纯源码）", async () => {
    const projectRoot = await makeProject("fp103-source", "script");
    const longform = await fs.readFile(path.join(repoRoot, "packs", "official-ai-video", "skills-longform", "film-workflow.md"), "utf8");
    const skill = await fs.readFile(path.join(repoRoot, "packs", "official-ai-video", "skills", "film-workflow", "SKILL.md"), "utf8");
    expect(longform).toContain("严禁改稿后再建基线");
    expect(longform).toContain("待返修批注.md");
    expect(longform).toContain(".cranefilm/shot-overrides.json");
    expect(skill).toContain("严禁改稿后才初始化");
    expect(skill).toContain("review_push");
    expect(skill).toContain(".cranefilm/shot-overrides.json");

    const agentsMd = await fs.readFile(path.join(projectRoot, "AGENTS.md"), "utf8");
    const handoffDoc = await fs.readFile(path.join(projectRoot, "文档", "智能体工作区", "边界与交接.md"), "utf8");
    expect(agentsMd).toContain("review push");
    expect(agentsMd).toContain("待返修批注.md");
    expect(agentsMd).toContain(".cranefilm/shot-overrides.json");
    expect(handoffDoc).toContain("review push");
    expect(handoffDoc).toContain("待返修批注.md");
    expect(handoffDoc).toContain(".cranefilm/shot-overrides.json");

    const mcpCtx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const mcpPrompts = buildMcpPrompts();
    const mcpResources = buildMcpResources(mcpCtx);
    expect(mcpCtx.editBoundaries.review).toContain("review_push");
    expect(JSON.stringify(mcpPrompts)).toContain("待返修批注.md");
    expect(JSON.stringify(mcpResources)).toContain("review_push");
  });

  test("模块 B：extractShotIdFromTrackedRelPath 与 push/unpushed 精准检出手工锁定冲突", async () => {
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光/分镜-01.md")).toBe("shot-001");
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBe("shot-001");
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/镜头组-001/镜头-007a_插入/分镜-02.md")).toBe("shot-007a");
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/镜头组-001/镜头-002_独白.md")).toBe("shot-002");
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/镜头组-001/镜头-003.md")).toBe("shot-003");
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/00_镜头总表.md")).toBeUndefined();
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/00_场总览.md")).toBeUndefined();
    expect(extractShotIdFromTrackedRelPath("03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md")).toBeUndefined();
    expect(extractShotIdFromTrackedRelPath("01_概念策划/剧本.md")).toBeUndefined();
    expect(extractShotIdFromTrackedRelPath("02_世界设定/角色/镜头-001/00_镜头-001.md")).toBeUndefined();

    const projectRoot = await makeProject("locked-conflicts", "script");
    const shot1Dir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001_开场");
    const shot2Dir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002_过场");
    await fs.ensureDir(shot1Dir);
    await fs.ensureDir(shot2Dir);
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001\n", "utf8");
    await fs.writeFile(path.join(shot1Dir, "00_镜头-001.md"), "# 镜头 001\n\n- 观看顺序：1\n- 目标时长：10秒\n", "utf8");
    await fs.writeFile(path.join(shot1Dir, "分镜-01.md"), "# 分镜-01\n\n初始画面。\n", "utf8");
    await fs.writeFile(path.join(shot2Dir, "00_镜头-002.md"), "# 镜头 002\n\n- 观看顺序：2\n- 目标时长：10秒\n", "utf8");
    await fs.writeFile(path.join(shot2Dir, "分镜-01.md"), "# 分镜-01\n\n第二镜初始画面。\n", "utf8");

    await initOrReadReviewBaseline(projectRoot, { force: true });

    await fs.outputFile(
      path.join(projectRoot, ".cranefilm", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              keyframes: [{ id: "keyframe-01", syncMode: "manual-locked", manualPrompt: "手工锁定首帧" }],
              video: { syncMode: "manual-locked", manualPrompt: "手工锁定视频" }
            },
            "shot-002": {
              skipKeyframes: true
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    // 仅改动 skipKeyframes 的镜头不产生锁定冲突
    await fs.writeFile(path.join(shot2Dir, "分镜-01.md"), "# 分镜-01\n\n第二镜更新画面。\n", "utf8");
    const unpushedNoConflict = await detectUnpushedChanges(projectRoot, { includeChecks: true });
    expect(unpushedNoConflict?.checks.lockedOverrideConflictCount).toBeUndefined();
    expect(unpushedNoConflict?.checks.lockedOverrideConflicts).toBeUndefined();

    // 改动手工锁定的镜头在 detectUnpushedChanges(includeChecks:true) 与 pushReviewBatch 均报出锁定冲突
    await fs.writeFile(path.join(shot1Dir, "分镜-01.md"), "# 分镜-01\n\n第一镜外部 AI 改稿。\n", "utf8");
    const unpushedWithConflict = await detectUnpushedChanges(projectRoot, { includeChecks: true });
    expect(unpushedWithConflict?.checks.lockedOverrideConflictCount).toBe(1);
    expect(unpushedWithConflict?.checks.lockedOverrideConflicts).toEqual([
      expect.objectContaining({
        shotId: "shot-001",
        relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001_开场/分镜-01.md"],
        lockedKeyframeIds: ["keyframe-01"],
        videoPromptLocked: true
      })
    ]);

    // includeChecks: false 严格保持 6 键 EMPTY_BATCH_CHECKS
    const fastUnpushed = await detectUnpushedChanges(projectRoot, { includeChecks: false });
    expect(fastUnpushed?.checks).toEqual({
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: []
    });

    const pushed = await pushReviewBatch({
      projectRoot,
      title: "更新第一镜与第二镜分镜",
      summary: "验证锁定冲突只报第一镜"
    });
    expect(pushed.batch.checks.lockedOverrideConflictCount).toBe(1);
    expect(pushed.batch.checks.lockedOverrideConflicts).toHaveLength(1);
    expect(pushed.batch.checks.lockedOverrideConflicts?.[0]?.shotId).toBe("shot-001");
    expect(pushed.batch.checks.lockedOverrideConflicts?.[0]?.reason).toContain("手工锁定");
  });
});
