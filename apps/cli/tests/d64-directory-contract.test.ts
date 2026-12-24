import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import fs from "fs-extra";
import { afterEach, describe, expect, test } from "vitest";

import { generatedLocalSurfaceIgnoreBlock } from "../src/lib/agent-workspace.js";
import {
  assembleContentTree,
  collectLockedPromptOverrides,
  renderAssembleSummary
} from "../src/lib/content-assemble.js";
import { parseStoryboardDocument } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { buildKeyframeRefs, buildVideoRefs, discoverAnchorAssets } from "../src/lib/libtv/assets.js";
import { referenceMediaIdentity } from "../src/lib/libtv/media-bridge.js";
import { matchSettingEntityDirForAnchor } from "../src/lib/libtv/refine.js";
import { buildMcpContext } from "../src/lib/mcp/context.js";
import { deriveProcessMediaDirectory } from "../src/lib/media-records.js";
import { renderShotReviewCanvases } from "../src/lib/obsidian/canvas.js";
import { renderDashboardFiles } from "../src/lib/obsidian/dashboard.js";
import { exportObsidianVault } from "../src/lib/obsidian/export.js";
import { renderGeneratedWorkflowNote, workflowVaultPath } from "../src/lib/obsidian/markdown.js";
import { scanProjectForObsidian } from "../src/lib/obsidian/scan.js";
import { verifyObsidianVault } from "../src/lib/obsidian/verify.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import { parseSettingDocument as parseSettingDocumentCore } from "../src/lib/setting-models-core.js";
import { listStep2SettingDocuments, parseSettingDocument, verifySettingIds } from "../src/lib/setting-models.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import { parseDispatchSheetSections } from "../src/lib/shot-graph.js";
import { verifyProject } from "../src/lib/verify.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

const MINIMAL_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function seedD64Project(options: { keyframeMode?: "all" | "on_demand" | "skip"; name?: string } = {}): Promise<string> {
  const targetRoot = await makeTempRoot("avw-d64-");
  const projectRoot = await createProject({
    targetRoot,
    projectName: options.name ?? "d64-contract-demo",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script",
    keyframeMode: options.keyframeMode ?? "all"
  });

  // Step 2: 4 categories with H1 single-entity folders + same-folder images (no _媒体/)
  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md"),
    [
      "# 林青",
      "",
      "- ID：chr-000000000000000000000001",
      "- 主角色：是",
      "- 三视图引用：@林青三视图",
      "",
      "## 外观特征",
      "",
      "- 服装：深灰棉布外套",
      "",
      "## 状态：雨夜",
      "",
      "- ID：sta-000000000000000000000011",
      "- 外观变化：肩部微湿，手持折伞"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(path.join(projectRoot, "02_世界设定", "角色", "林青", "林青三视图.png"), MINIMAL_PNG);

  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "场景", "早市", "00_早市.md"),
    [
      "# 早市",
      "",
      "- ID：scn-000000000000000000000002",
      "- 需要场景图：是",
      "- 场景图引用：@早市场景图",
      "",
      "## 角度：巷口平视",
      "",
      "- ID：ang-000000000000000000000021",
      "- 机位说明：清晨巷口平视向内延伸"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(path.join(projectRoot, "02_世界设定", "场景", "早市", "早市场景图.png"), MINIMAL_PNG);

  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "道具", "青瓷茶壶", "00_青瓷茶壶.md"),
    [
      "# 青瓷茶壶",
      "",
      "- ID：prop-000000000000000000000003",
      "- 道具图引用：@青瓷茶壶道具图"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(path.join(projectRoot, "02_世界设定", "道具", "青瓷茶壶", "青瓷茶壶道具图.png"), MINIMAL_PNG);

  await fs.outputFile(
    path.join(projectRoot, "02_世界设定", "风格", "写实纪实", "00_写实纪实.md"),
    [
      "# 写实纪实",
      "",
      "- ID：sty-000000000000000000000004",
      "- 风格图引用：@写实纪实风格图"
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(path.join(projectRoot, "02_世界设定", "风格", "写实纪实", "写实纪实风格图.png"), MINIMAL_PNG);

  // Step 3: 03_分镜与镜头/ with titled 3-level hierarchy
  const sceneDirName = "场-001_晨光早市";
  const groupDirName = "镜头组-001_开摊";
  const shotDirName = "镜头-001_推门见光";
  const shotDir = path.join(projectRoot, "03_分镜与镜头", sceneDirName, groupDirName, shotDirName);
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", sceneDirName, "00_场总览.md"),
    "# 场-001：晨光早市\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n",
    "utf8"
  );
  await fs.outputFile(
    path.join(projectRoot, "03_分镜与镜头", sceneDirName, groupDirName, "00_镜头组总览.md"),
    "# 镜头组-001：开摊\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n",
    "utf8"
  );
  await fs.outputFile(
    path.join(shotDir, `00_${shotDirName}.md`),
    [
      "# 镜头 001：推门见光",
      "",
      "- 观看顺序：1",
      "- 目标时长：10 秒",
      "",
      "## 一、分镜速览",
      "",
      "<!-- avw:auto:start name=分镜速览 -->",
      "<!-- avw:auto:end name=分镜速览 -->",
      "",
      "## 二、图片提示词",
      "",
      "<!-- avw:auto:start name=图片提示词 -->",
      "<!-- avw:auto:end name=图片提示词 -->",
      "",
      "## 三、完整视频提示词",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      "写实电影质感，使用 @林青三视图 与 @早市场景图。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "<!-- avw:auto:start name=镜头段拼装 -->",
      "<!-- avw:auto:end name=镜头段拼装 -->",
      "",
      "<!-- avw:manual:start name=视频提示词后段 -->",
      "自然晨光收尾，无配乐、无字幕。",
      "<!-- avw:manual:end name=视频提示词后段 -->",
      "",
      "### 完整视频提示词预览（自动生成）",
      "",
      "<!-- avw:auto:start name=完整视频提示词预览 -->",
      "<!-- avw:auto:end name=完整视频提示词预览 -->"
    ].join("\n"),
    "utf8"
  );

  const hasKeyframes = options.keyframeMode !== "skip";
  await fs.outputFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：推门入市",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景，平视。",
      "- **画面与动作**：林青在早市摊前推开木门。",
      "- **分镜时长**：5 秒",
      "",
      "## 二、本段关键帧",
      "",
      ...(hasKeyframes
        ? [
            "#### 关键帧 01",
            "",
            "- 对应分镜：分镜 1",
            "- 关键时刻：门刚推开半扇",
            "",
            "```text",
            "@林青三视图，@早市场景图，林青推开木门半扇，清晨暖光。避免：现代广告牌。",
            "```"
          ]
        : ["无。"]),
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头1：中景跟拍林青推开木门走进早市，@林青三视图 与 @早市场景图。",
      "```"
    ].join("\n"),
    "utf8"
  );
  await fs.outputFile(
    path.join(shotDir, "分镜-02.md"),
    [
      "# 分镜-02：抬手拎壶",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：近景，微俯。",
      "- **画面与动作**：林青抬手提起青瓷茶壶。",
      "- **分镜时长**：5 秒",
      "",
      "## 二、本段关键帧",
      "",
      ...(hasKeyframes
        ? [
            "#### 关键帧 02",
            "",
            "- 对应分镜：分镜 2",
            "- 关键时刻：手指扣住壶把",
            "",
            "```text",
            "@林青三视图，@青瓷茶壶道具图，林青手指扣住壶把微抬。避免：塑料反光。",
            "```"
          ]
        : ["无。"]),
      "",
      "## 三、视频提示词片段",
      "",
      "```text",
      "镜头2：近景切至林青提起青瓷茶壶倒出热茶。",
      "```"
    ].join("\n"),
    "utf8"
  );

  return projectRoot;
}

describe("D64 directory contract", () => {
  test("Step 2 H1 single-entity parsing, 00_设定总表.md generation & exclusion, and same-folder image discovery", async () => {
    const projectRoot = await seedD64Project();
    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);

    // 1. listStep2SettingDocuments finds all 4 categories and excludes 00_设定总表.md
    const docs = await listStep2SettingDocuments(projectRoot);
    expect(docs.map((doc) => doc.relPath).sort()).toEqual(
      [
        "02_世界设定/场景/早市/00_早市.md",
        "02_世界设定/角色/林青/00_林青.md",
        "02_世界设定/道具/青瓷茶壶/00_青瓷茶壶.md",
        "02_世界设定/风格/写实纪实/00_写实纪实.md"
      ].sort()
    );

    // 2. Single-entity H1 parsing preserves children and does not split non-variant H2 headings
    const roleDoc = docs.find((doc) => doc.category === "character")!;
    const parsedRole = parseSettingDocument(roleDoc.content, roleDoc.relPath);
    expect(parsedRole.issues).toEqual([]);
    expect(parsedRole.items).toHaveLength(1);
    expect(parsedRole.items[0]?.name).toBe("林青");
    expect(parsedRole.items[0]?.id).toBe("chr-000000000000000000000001");
    expect(parsedRole.items[0]?.children.map((child) => ({ kind: child.kind, name: child.name, id: child.id }))).toEqual([
      { kind: "state", name: "雨夜", id: "sta-000000000000000000000011" }
    ]);

    const sceneDoc = docs.find((doc) => doc.category === "scene")!;
    const parsedScene = parseSettingDocument(sceneDoc.content, sceneDoc.relPath);
    expect(parsedScene.items).toHaveLength(1);
    expect(parsedScene.items[0]?.children.map((child) => child.kind)).toEqual(["angle"]);

    expect(parseSettingDocument(docs.find((doc) => doc.category === "prop")!.content, "02_世界设定/道具/青瓷茶壶/00_青瓷茶壶.md").items[0]?.kind).toBe("prop");
    expect(parseSettingDocument(docs.find((doc) => doc.category === "style")!.content, "02_世界设定/风格/写实纪实/00_写实纪实.md").items[0]?.kind).toBe("style");

    // 3. 00_设定总表.md generated with all 4 sections + image counts + relative links, and excluded from parser
    const overviewPath = path.join(projectRoot, "02_世界设定", "00_设定总表.md");
    const overviewText = await fs.readFile(overviewPath, "utf8");
    for (const heading of ["## 角色", "## 场景", "## 道具", "## 风格"]) {
      expect(overviewText).toContain(heading);
    }
    expect(overviewText).toContain("chr-000000000000000000000001");
    expect(overviewText).toContain("[打开](./角色/林青/00_林青.md)");
    expect(overviewText).toContain("| 林青 | chr-000000000000000000000001 | 状态：雨夜 | @林青三视图 | 1 |");
    expect(parseSettingDocument(overviewText, "02_世界设定/00_设定总表.md")).toEqual({
      items: [],
      ids: new Set(),
      issues: []
    });

    // 4. Same-folder image discovery finds images directly in entity folder (no _媒体/)
    const anchors = await discoverAnchorAssets(projectRoot);
    const byToken = new Map(anchors.map((item) => [item.token, item.localPath]));
    expect(byToken.get("@林青三视图")).toBe(path.join(projectRoot, "02_世界设定", "角色", "林青", "林青三视图.png"));
    expect(byToken.get("@早市场景图")).toBe(path.join(projectRoot, "02_世界设定", "场景", "早市", "早市场景图.png"));
    expect(byToken.get("@青瓷茶壶道具图")).toBe(path.join(projectRoot, "02_世界设定", "道具", "青瓷茶壶", "青瓷茶壶道具图.png"));
    expect(byToken.get("@写实纪实风格图")).toBe(path.join(projectRoot, "02_世界设定", "风格", "写实纪实", "写实纪实风格图.png"));
  });

  test("Step 3 03_分镜与镜头/ preview block matches Step 5 verbatim and is not flagged as legacy coexist", async () => {
    const projectRoot = await seedD64Project();
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const summaryPath = path.join(
      projectRoot,
      "03_分镜与镜头",
      "场-001_晨光早市",
      "镜头组-001_开摊",
      "镜头-001_推门见光",
      "00_镜头-001_推门见光.md"
    );
    const summaryText = await fs.readFile(summaryPath, "utf8");
    const previewMatch = summaryText.match(
      /<!-- avw:auto:start name=完整视频提示词预览 -->[\s\S]*?```text\n([\s\S]*?)\n```[\s\S]*?<!-- avw:auto:end name=完整视频提示词预览 -->/u
    );
    expect(previewMatch).not.toBeNull();
    const previewPrompt = previewMatch![1]!;
    expect(previewPrompt).toContain("写实电影质感");
    expect(previewPrompt).toContain("镜头1：");
    expect(previewPrompt).toContain("镜头2：");
    expect(previewPrompt).toContain("自然晨光收尾，无配乐、无字幕。");

    const step5Sheet = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    const step5Copyable = step5Sheet.match(/#### 可复制提示词\n\n```text\n([\s\S]*?)\n```/u)?.[1];
    expect(step5Copyable).toBe(previewPrompt);

    // 03_分镜与镜头/ MUST NOT trigger content-legacy-and-tree-coexist
    const verifiedClean = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifiedClean.issues.filter((i) => i.code === "content-legacy-and-tree-coexist")).toEqual([]);
    expect(verifiedClean.issues).toEqual([]);

    // Negative check: putting an unmigrated legacy shot file inside 内容/ MUST trigger content-legacy-and-tree-coexist
    await fs.outputFile(
      path.join(projectRoot, "内容", "场-001", "镜头组-001", "镜头-001.md"),
      "# 镜头-001：旧目录残留\n",
      "utf8"
    );
    const verifiedLegacy = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifiedLegacy.issues.some((i) => i.code === "content-legacy-and-tree-coexist")).toBe(true);
  });

  test("Step 4/5 master sheets, anchors, dispatch markers, skip mode, and read-only .cranefilm/shot-overrides.json merge", async () => {
    // A. skip mode renders skip notice and no dispatch sections
    const skipRoot = await seedD64Project({ keyframeMode: "skip", name: "d64-skip-mode" });
    await assembleContentTree(skipRoot, { force: true, skipBackup: true });
    const skipSheet = await fs.readFile(path.join(skipRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    expect(skipSheet).toContain("workflow.keyframe_mode: skip");
    expect(skipSheet).not.toContain("<!-- avw:dispatch:start");
    const skipStep5 = await fs.readFile(path.join(skipRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(skipStep5).toContain("无独立关键帧");

    // B. standard mode master sheets + dispatch markers + anchors + no per-shot md files
    const projectRoot = await seedD64Project({ keyframeMode: "all", name: "d64-master-sheets" });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const step4SheetPath = path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md");
    const step5SheetPath = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");
    const step4Sheet = await fs.readFile(step4SheetPath, "utf8");
    const step5Sheet = await fs.readFile(step5SheetPath, "utf8");

    expect(step4Sheet).toContain(
      "<!-- avw:dispatch:start kind=image scene=scene-001 group=group-001 shot=shot-001 keyframe=keyframe-01 -->"
    );
    expect(step4Sheet).toContain('<a id="shot-001-keyframe-01"></a>');
    expect(step4Sheet).toContain('<a id="shot-001-keyframe-02"></a>');
    expect(step4Sheet).toContain("<!-- avw:dispatch:end -->");
    expect(step4Sheet).toContain("`04_关键帧生成/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光/`");

    expect(step5Sheet).toContain(
      "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->"
    );
    expect(step5Sheet).toContain('<a id="shot-001"></a>');
    expect(step5Sheet).toContain("../04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01");
    expect(step5Sheet).toContain("`05_视频生成/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光/`");

    expect(await fs.readdir(path.join(projectRoot, "04_关键帧生成"))).toEqual(["00_图片发片提示词总单.md"]);
    const step5TopEntries = await fs.readdir(path.join(projectRoot, "05_视频生成"));
    expect(step5TopEntries.filter((name) => name.endsWith(".md"))).toEqual(["00_视频发片提示词总单.md"]);

    // C. .cranefilm/shot-overrides.json read-only merge: manualPrompt + deletedKeyframeIds
    const overridesPath = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
    const overridePayload = JSON.stringify(
      {
        version: 1,
        shots: {
          "shot-001": {
            deletedKeyframeIds: ["keyframe-02"],
            keyframes: [
              {
                id: "keyframe-01",
                syncMode: "manual-locked",
                manualPrompt: "手工锁定关键帧提示词：晨光穿透木门形成丁达尔光柱。"
              }
            ],
            video: {
              syncMode: "manual-locked",
              manualPrompt: "手工锁定视频提示词：镜头一镜到底推入早市，无配乐、无字幕。"
            }
          }
        }
      },
      null,
      2
    );
    await fs.outputFile(overridesPath, overridePayload, "utf8");
    const sourceSbBefore = await fs.readFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001_晨光早市", "镜头组-001_开摊", "镜头-001_推门见光", "分镜-01.md"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const step4Merged = await fs.readFile(step4SheetPath, "utf8");
    const step5Merged = await fs.readFile(step5SheetPath, "utf8");
    expect(step4Merged).toContain("手工锁定关键帧提示词：晨光穿透木门形成丁达尔光柱。");
    expect(step4Merged).not.toContain('id="shot-001-keyframe-02"');
    expect(step5Merged).toContain("手工锁定视频提示词：镜头一镜到底推入早市，无配乐、无字幕。");
    expect(await fs.readFile(overridesPath, "utf8")).toBe(overridePayload);
    expect(
      await fs.readFile(
        path.join(projectRoot, "03_分镜与镜头", "场-001_晨光早市", "镜头组-001_开摊", "镜头-001_推门见光", "分镜-01.md"),
        "utf8"
      )
    ).toBe(sourceSbBefore);

    // D. skipKeyframes: true hides shot from Step 4 sections and notes it explicitly
    await fs.outputFile(
      overridesPath,
      JSON.stringify({ version: 1, shots: { "shot-001": { skipKeyframes: true } } }, null, 2),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const step4Skipped = await fs.readFile(step4SheetPath, "utf8");
    expect(step4Skipped).toContain("## 已跳过关键帧的镜头");
    expect(step4Skipped).toContain("skipKeyframes: true");
    expect(step4Skipped).not.toContain("<!-- avw:dispatch:start");

    // E. Corrupt .cranefilm/shot-overrides.json is silently ignored without crashing or modifying the file
    await fs.outputFile(overridesPath, "{corrupt json", "utf8");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(await fs.readFile(overridesPath, "utf8")).toBe("{corrupt json");
    expect(await fs.readFile(step4SheetPath, "utf8")).toContain('id="shot-001-keyframe-01"');
  });

  test("symmetric 3-level shot media folders contain no _媒体/ wrapper", () => {
    expect(
      deriveProcessMediaDirectory({
        category: "keyframe",
        sceneDirectory: "场-001_晨光早市",
        groupDirectory: "镜头组-001_开摊",
        shotDirectory: "镜头-001_推门见光"
      })
    ).toBe("04_关键帧生成/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光");

    expect(
      deriveProcessMediaDirectory({
        category: "video",
        sceneDirectory: "场-001_晨光早市",
        groupDirectory: "镜头组-001_开摊",
        shotDirectory: "镜头-001_推门见光"
      })
    ).toBe("05_视频生成/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光");

    expect(deriveProcessMediaDirectory({ category: "character", entityDirectory: "林青" })).toBe("02_世界设定/角色/林青");
    expect(deriveProcessMediaDirectory({ category: "scene", entityDirectory: "早市" })).toBe("02_世界设定/场景/早市");
    expect(deriveProcessMediaDirectory({ category: "prop", entityDirectory: "青瓷茶壶" })).toBe("02_世界设定/道具/青瓷茶壶");
    expect(deriveProcessMediaDirectory({ category: "style", entityDirectory: "写实纪实" })).toBe("02_世界设定/风格/写实纪实");
    expect(deriveProcessMediaDirectory({ category: "transition" })).toBe("05_视频生成/_衔接帧");

    for (const dir of [
      deriveProcessMediaDirectory({ category: "keyframe", sceneDirectory: "场-001", groupDirectory: "镜头组-001", shotDirectory: "镜头-001" }),
      deriveProcessMediaDirectory({ category: "video", sceneDirectory: "场-001", groupDirectory: "镜头组-001", shotDirectory: "镜头-001" }),
      deriveProcessMediaDirectory({ category: "character", entityDirectory: "林青" })
    ]) {
      expect(dir).not.toContain("_媒体");
    }
  });

  test(".gitignore uses extension-based media ignore rules without brace expansion and keeps .md tracked", async () => {
    const projectRoot = await seedD64Project({ name: "d64-gitignore" });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const gitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    const lines = gitignore.split(/\r?\n/u).filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"));

    expect(lines.some((line) => line.includes("{") || line.includes("}"))).toBe(false);
    expect(generatedLocalSurfaceIgnoreBlock).not.toMatch(/[{}]/u);
    for (const expected of [
      "02_世界设定/**/*.png",
      "02_世界设定/**/*.jpg",
      "04_关键帧生成/**/*.png",
      "04_关键帧生成/**/*.mp4",
      "05_视频生成/**/*.png",
      "05_视频生成/**/*.mp4"
    ]) {
      expect(lines).toContain(expected);
    }

    await execFileAsync("git", ["init"], { cwd: projectRoot });
    const checkIgnored = async (relPath: string): Promise<boolean> => {
      try {
        await execFileAsync("git", ["check-ignore", "-q", relPath], { cwd: projectRoot });
        return true;
      } catch (err) {
        const code = (err as { code?: number }).code;
        if (code === 1) return false;
        throw err;
      }
    };

    expect(await checkIgnored("02_世界设定/角色/林青/林青三视图.png")).toBe(true);
    expect(await checkIgnored("04_关键帧生成/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光/kf.png")).toBe(true);
    expect(await checkIgnored("05_视频生成/场-001_晨光早市/镜头组-001_开摊/镜头-001_推门见光/vid.mp4")).toBe(true);

    expect(await checkIgnored("02_世界设定/00_设定总表.md")).toBe(false);
    expect(await checkIgnored("02_世界设定/角色/林青/00_林青.md")).toBe(false);
    expect(await checkIgnored("03_分镜与镜头/00_镜头总表.md")).toBe(false);
    expect(await checkIgnored("04_关键帧生成/00_图片发片提示词总单.md")).toBe(false);
    expect(await checkIgnored("05_视频生成/00_视频发片提示词总单.md")).toBe(false);
  });

  test("Obsidian export has zero double-scanning and passes anchor verification on a D64 project", async () => {
    const projectRoot = await seedD64Project({ name: "d64-obsidian" });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const scanned = await scanProjectForObsidian(projectRoot);
    const sourcePaths = scanned.map((entry) => entry.sourcePath);
    // No duplicate sourcePaths (03_分镜与镜头/ must NOT be double-scanned)
    expect(new Set(sourcePaths).size).toBe(sourcePaths.length);
    expect(sourcePaths).toContain("02_世界设定/00_设定总表.md");
    expect(sourcePaths).toContain("02_世界设定/角色/林青/00_林青.md");
    expect(sourcePaths).toContain("04_关键帧生成/00_图片发片提示词总单.md");
    expect(sourcePaths).toContain("05_视频生成/00_视频发片提示词总单.md");

    const vaultRoot = path.join(await makeTempRoot("avw-d64-vault-"), "vault");
    await exportObsidianVault({ projectRoot, outRoot: vaultRoot, force: false, includePluginRecipes: true });
    const verification = await verifyObsidianVault({ projectRoot, vaultRoot });
    expect(verification.issues).toEqual([]);
    expect(verification.ok).toBe(true);

    // Negative check: breaking an anchor target in the projected Step 5 master sheet fails anchor verification
    const step5Entry = scanned.find((entry) => entry.sourcePath === "05_视频生成/00_视频发片提示词总单.md")!;
    const projectedStep5 = path.join(vaultRoot, ...workflowVaultPath(step5Entry).split("/"));
    const step5Text = await fs.readFile(projectedStep5, "utf8");
    const brokenStep5Text = step5Text.replace("#shot-001-keyframe-01", "#shot-001-keyframe-99");
    expect(brokenStep5Text).not.toBe(step5Text);
    await fs.writeFile(projectedStep5, brokenStep5Text, "utf8");
    const brokenVerification = await verifyObsidianVault({ projectRoot, vaultRoot });
    expect(brokenVerification.issues.some((issue) => issue.code === "broken-obsidian-markdown-anchor")).toBe(true);
  });

  test(".cranefilm/shot-overrides.json edge semantics match Desktop (auto ignores stale manualPrompt, empty override avoidTerms, soundConstraints, tailStyle)", async () => {
    const projectRoot = await seedD64Project({ name: "d64-override-edges" });
    const overridesPath = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
    await fs.outputFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              keyframes: [
                {
                  id: "keyframe-01",
                  syncMode: "auto",
                  manualPrompt: "过期残留手工关键帧文案_绝不应出现",
                  avoidMode: "override",
                  avoidTerms: []
                }
              ],
              video: {
                syncMode: "auto",
                manualPrompt: "过期残留手工视频文案_绝不应出现",
                tailStyle: "柔和胶片颗粒收尾",
                soundConstraints: {
                  keepAmbient: true,
                  noMusic: false,
                  noSubtitle: false
                }
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);

    const step4Sheet = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    const step5Sheet = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");

    expect(step4Sheet).not.toContain("过期残留手工关键帧文案_绝不应出现");
    const kf1Section = step4Sheet.match(
      /<!-- avw:dispatch:start[^>]*keyframe=keyframe-01[^>]*-->[\s\S]*?<!-- avw:dispatch:end -->/u
    )?.[0];
    expect(kf1Section).toBeDefined();
    expect(kf1Section).toContain("（桌面端已覆写清空避免词）");
    expect(kf1Section).not.toContain("避免：现代城市天际线");

    expect(step5Sheet).not.toContain("过期残留手工视频文案_绝不应出现");
    expect(step5Sheet).toContain("- 保留环境声。");
    expect(step5Sheet).not.toContain("- 无配乐、无字幕。");
    expect(step5Sheet).toContain("| 风格与收束覆写 | 柔和胶片颗粒收尾 |");

    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verified.issues).toEqual([]);
  });

  test("D64 audit regressions: single-entity metadata headings, supplemental notes, H3 keyframes, linter/Step5/LibTV/MCP/Obsidian fixes", async () => {
    // 1. setting-models-core split + ## 参考资产 / ## 风格说明 preserved + trailingStructureStartLine reset
    const roleWithRefSection = [
      "# 林青",
      "",
      "## 参考资产",
      "",
      "- ID：chr-000000000000000000000099",
      "- 主角色：是",
      "- 三视图引用：@林青三视图",
      "",
      "## 风格说明",
      "",
      "- 美术基调：柔和写实",
      "",
      "## 连续性规则",
      "",
      "- 规则说明：不可忽略",
      "",
      "## 参考图版式与用途",
      "",
      "- 版式：三视图",
      "",
      "## 外观补充",
      "",
      "- 披风：青灰色"
    ].join("\n");
    const parsedRole = parseSettingDocumentCore(roleWithRefSection, "02_世界设定/角色/林青/00_林青.md");
    expect(parsedRole.issues).toEqual([]);
    expect(parsedRole.items[0]?.id).toBe("chr-000000000000000000000099");
    expect(parsedRole.items[0]?.fields.some((f) => f.label === "三视图引用" && f.value === "@林青三视图")).toBe(true);
    expect(parsedRole.items[0]?.fields.some((f) => f.label === "美术基调")).toBe(true);
    expect(parsedRole.items[0]?.fields.some((f) => f.label === "披风" && f.value === "青灰色")).toBe(true);

    // Supplemental .md inside entity folder does not trigger missing-setting-id or duplicate overview rows/counts
    const projectRoot = await seedD64Project({ name: "d64-audit-regressions" });
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定", "角色", "林青", "人物小传补充.md"),
      ["# 林青补充笔记", "", "## 性格草稿", "", "- 主角色：是", "- 说明：背景笔记"].join("\n"),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const overviewText = await fs.readFile(path.join(projectRoot, "02_世界设定", "00_设定总表.md"), "utf8");
    const linQingRows = overviewText.split(/\r?\n/u).filter((line) => line.startsWith("| 林青 "));
    expect(linQingRows).toHaveLength(1);
    expect(linQingRows[0]).toContain("| 1 |");
    const verifiedSupp = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verifiedSupp.issues.filter((i) => i.code === "missing-setting-id" || i.code === "missing-character-triview")).toEqual([]);
    // Explicit invalid ID in supplemental note is still caught
    const suppInvalidIssues = verifySettingIds([
      {
        relPath: "02_世界设定/角色/林青/坏补充.md",
        content: "# 林青补充\n\n- ID：not-a-valid-id\n"
      }
    ]);
    expect(suppInvalidIssues.some((i) => i.code === "invalid-setting-id")).toBe(true);

    // 2. ### 关键帧 01 parsed properly under ## 二、本段关键帧
    const sbWithH3Kf = parseStoryboardDocument(
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
      [
        "# 分镜-01：测试",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **画面与动作**：测试画面。",
        "",
        "## 二、本段关键帧",
        "",
        "### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：推门瞬间",
        "",
        "```text",
        "中文画面提示词",
        "```",
        "",
        "### 关键帧 02",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：回眸瞬间",
        "",
        "```text",
        "第二个画面提示词",
        "```",
        "",
        "## 三、视频提示词片段",
        "",
        "```text",
        "镜头1：测试视频提示词。",
        "```"
      ].join("\n")
    );
    expect(sbWithH3Kf.keyframes.map((kf) => kf.id)).toEqual(["keyframe-01", "keyframe-02"]);

    // 3. prompt-linter + Step 5 dispatch sheet + MCP context + LibTV assets respect syncMode:auto, skipKeyframes, deletedKeyframeIds, traversal slot.path, locked empty manualPrompt
    const overridesPath = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
    await fs.outputFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              deletedKeyframeIds: ["keyframe-02"],
              keyframes: [
                {
                  id: "keyframe-01",
                  syncMode: "auto",
                  manualPrompt: "过期禁词画面向东走去，绝对不应参与检查或出图。"
                }
              ],
              video: {
                syncMode: "auto",
                manualPrompt: "过期禁词视频向北移动，绝对不应参与检查或出图。",
                referenceOrder: [
                  { id: "slot-1", title: "林青主图", path: "../../outside-secret.png" }
                ]
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const step4After = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    const step5After = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(step4After.match(/目标图片存放目录/gu)?.length).toBe(1);
    expect(step5After).not.toContain("#shot-001-keyframe-02");
    expect(step5After).toContain("| 参考素材 | 林青主图 |");
    expect(step5After).not.toContain("outside-secret.png");

    const { config } = await readProjectConfig(projectRoot);
    const lintAuto = await lintProjectPrompts({ projectRoot, config });
    expect([...lintAuto.issues, ...lintAuto.warnings].some((item) => item.message.includes("向东") || item.message.includes("向北"))).toBe(false);

    const kfRefsAuto = await buildKeyframeRefs(projectRoot);
    const vidRefsAuto = await buildVideoRefs(projectRoot);
    expect(kfRefsAuto.find((item) => item.keyframeId === "keyframe-01")?.prompt).not.toContain("过期禁词画面");
    expect(vidRefsAuto.find((item) => item.shotId === "shot-001")?.prompt).not.toContain("过期禁词视频");
    expect(vidRefsAuto.find((item) => item.shotId === "shot-001")?.keyframePaths).toHaveLength(1);

    // Locked empty manualPrompt does not crash and emits empty fenced block in Step 4 and Step 5
    await fs.outputFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              keyframes: [{ id: "keyframe-01", syncMode: "manual-locked", manualPrompt: "" }],
              video: { syncMode: "manual-locked", manualPrompt: "" }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const step4EmptySheet = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    const step5EmptySheet = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(step4EmptySheet).toMatch(/#### 可复制提示词\n\n```text\n\n```/u);
    expect(step5EmptySheet).toMatch(/#### 可复制提示词\n\n```text\n\n```/u);
    const step5EmptyVerified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(step5EmptyVerified.issues.filter((i) => i.message.includes("无配乐") || i.message.includes("无字幕"))).toEqual([]);

    // skipKeyframes: true hides keyframes in MCP context and omits Step 4 sheet path
    await fs.outputFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              skipKeyframes: true
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const mcpCtx = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const shot001Ctx = mcpCtx.shots.find((s) => s.id === "shot-001")!;
    expect(shot001Ctx.storyboards?.every((sb) => sb.keyframes.length === 0)).toBe(true);
    expect(shot001Ctx.sourcePaths.imagePrompts).toEqual([]);
    expect(shot001Ctx.sourcePaths.imagePrompt).toBe("");

    // 4. dispatch end marker inside fenced code block does not truncate parsing
    const dispatchSheetPath = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");
    await fs.outputFile(
      dispatchSheetPath,
      [
        "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-001 -->",
        "```text",
        "前段内容",
        "<!-- avw:dispatch:end -->",
        "后段仍在代码块内",
        "```",
        "<!-- avw:dispatch:end -->"
      ].join("\n"),
      "utf8"
    );
    const parsedDispatch = await parseDispatchSheetSections(projectRoot, 5);
    expect(parsedDispatch[0]?.content).toContain("后段仍在代码块内");

    // 5. LibTV: child variant not matched as primary, style-image routes to 02_世界设定/风格/<名>/, refine boundary/case matching
    const roleVariantRoot = await makeTempRoot("avw-d64-variant-");
    await fs.outputFile(
      path.join(roleVariantRoot, "02_世界设定", "角色", "林青", "00_林青.md"),
      "# 林青\n\n- ID：chr-000000000000000000000001\n- 主角色：是\n- 三视图引用：@林青三视图\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(roleVariantRoot, "02_世界设定", "角色", "林青", "林青_雨夜三视图_v001_c01.png"),
      MINIMAL_PNG
    );
    await fs.writeFile(
      path.join(roleVariantRoot, "02_世界设定", "角色", "林青", "林青_雪夜三视图_v001_c01.png"),
      MINIMAL_PNG
    );
    const variantAnchors = await discoverAnchorAssets(roleVariantRoot);
    expect(variantAnchors.find((a) => a.token === "@林青三视图")?.localPath).toBeUndefined();

    // Primary image (常规三视图) + leading <类别>-NNN_ prefix resolves cleanly
    await fs.writeFile(
      path.join(roleVariantRoot, "02_世界设定", "角色", "林青", "角色-001_林青_常规三视图_v001_c01.png"),
      MINIMAL_PNG
    );
    const primaryAnchors = await discoverAnchorAssets(roleVariantRoot);
    expect(primaryAnchors.find((a) => a.token === "@林青三视图")?.localPath).toBe(
      path.join(roleVariantRoot, "02_世界设定", "角色", "林青", "角色-001_林青_常规三视图_v001_c01.png")
    );

    const styleIdentity = referenceMediaIdentity("@写实纪实风格图", "style-image", "写实纪实");
    expect(styleIdentity.category).toBe("style");
    expect(styleIdentity.mediaDir).toBe("02_世界设定/风格/写实纪实");

    expect(
      matchSettingEntityDirForAnchor(
        [{ category: "character", entityDir: "阿林" }],
        "character-triview",
        "阿林娘",
        "阿林娘三视图",
        false
      )
    ).toBeUndefined();
    expect(
      matchSettingEntityDirForAnchor(
        [{ category: "character", entityDir: "Hero" }],
        "character-triview",
        "hero",
        "hero三视图",
        true
      )
    ).toBe("Hero");

    // 6. Obsidian: non-content-tree mode emits no stray empty `- 本镜分镜（内容树）：` bullet; markdown rewrites `<...>` links with spaces; canvas uses subpath
    const nonCtDashboards = renderDashboardFiles(
      "legacy-demo",
      [
        {
          sourcePath: "03_分镜脚本/镜头组-001/镜头-001.md",
          sourceKind: "storyboard",
          step: 3,
          title: "镜头-001",
          headingTitle: "镜头 001",
          shotGroupId: "group-001",
          shotId: "shot-001"
        }
      ],
      false,
      undefined,
      null,
      false,
      undefined,
      "all",
      false
    );
    const legacyShotPage = nonCtDashboards.find((file) => file.vaultPath.includes("shot-001"))!;
    expect(legacyShotPage.content).not.toContain("- 本镜分镜（内容树）：");
    expect(legacyShotPage.content).not.toContain("`03_分镜与镜头/`");
    expect(legacyShotPage.content).toContain("审阅图片提示词连续性时，以本镜分镜脚本为参照。");
    expect(legacyShotPage.content).toContain("- 分镜脚本、图片提示词与视频提示词源文件保持一致。");

    const spacedTargetFile = {
      sourcePath: "02_世界设定/角色/林 青/00_林 青.md",
      sourceKind: "index" as const,
      step: 2,
      title: "林 青",
      headingTitle: "林 青"
    };
    const fromFile = {
      sourcePath: "02_世界设定/场景/早市/00_早市.md",
      sourceKind: "index" as const,
      step: 2,
      title: "早市",
      headingTitle: "早市"
    };
    const renderedSpaced = renderGeneratedWorkflowNote(
      fromFile,
      "参见 [林青](<../../角色/林 青/00_林 青.md#外观特征>)",
      "demo",
      [fromFile, spacedTargetFile]
    );
    expect(renderedSpaced).toContain("[[01_阶段审核/02_世界设定/角色/林 青/00_林 青#外观特征|林青]]");

    const ctCanvases = renderShotReviewCanvases(
      [
        {
          sourcePath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          sourceKind: "storyboard",
          step: 3,
          title: "分镜-01",
          headingTitle: "分镜 01",
          shotGroupId: "group-001",
          shotId: "shot-001",
          keyframeIds: ["keyframe-01"]
        },
        {
          sourcePath: "04_关键帧生成/00_图片发片提示词总单.md",
          sourceKind: "image-prompt",
          step: 4,
          title: "图片发片提示词总单"
        },
        {
          sourcePath: "05_视频生成/00_视频发片提示词总单.md",
          sourceKind: "video-prompt",
          step: 5,
          title: "视频发片提示词总单"
        }
      ],
      "all"
    );
    const parsedCanvas = JSON.parse(ctCanvases[0]!.content) as {
      nodes: Array<{ id: string; file?: string; subpath?: string }>;
    };
    const kfNode = parsedCanvas.nodes.find((n) => n.id === "image-prompt-sheet")!;
    const vidNode = parsedCanvas.nodes.find((n) => n.id === "video-prompt")!;
    expect(kfNode.file).not.toContain("#");
    expect(kfNode.subpath).toBe("#shot-001-keyframe-01");
    expect(vidNode.file).not.toContain("#");
    expect(vidNode.subpath).toBe("#shot-001");
  });

  test("collectLockedPromptOverrides & assembleContentTree report locked desktop overrides without polluting issues", async () => {
    expect(collectLockedPromptOverrides(null)).toEqual([]);
    expect(
      collectLockedPromptOverrides({
        version: 1,
        shots: {
          "shot-010": {
            video: { syncMode: "manual-locked", manualPrompt: "第十镜锁定视频词" }
          },
          "shot-002": {
            skipKeyframes: true,
            keyframes: [{ id: "keyframe-01", syncMode: "manual-locked", manualPrompt: "被跳过的锁定帧" }]
          },
          "shot-007a": {
            deletedKeyframeIds: ["keyframe-02"],
            keyframes: [
              { id: "keyframe-01", syncMode: "auto", manualPrompt: "自动同步不算锁定" },
              { id: "keyframe-02", syncMode: "manual-locked", manualPrompt: "已删除帧不算锁定" },
              { id: "keyframe-03", manualPrompt: "省略 syncMode 的兼容锁定" }
            ]
          },
          "shot-001": {
            keyframes: [{ id: "keyframe-01", syncMode: "manual-locked", manualPrompt: "第一镜锁定关键帧" }],
            video: { syncMode: "auto", manualPrompt: "视频已解锁" }
          }
        }
      })
    ).toEqual([
      { shotId: "shot-001", lockedKeyframeIds: ["keyframe-01"], videoPromptLocked: false },
      {
        shotId: "shot-007a",
        lockedKeyframeIds: ["keyframe-03"],
        videoPromptLocked: false,
        deletedKeyframeIds: ["keyframe-02"]
      },
      { shotId: "shot-010", lockedKeyframeIds: [], videoPromptLocked: true }
    ]);

    const withSkip = collectLockedPromptOverrides(
      { version: 1, shots: { "shot-002": { skipKeyframes: true } } },
      { includeSkipSummary: true }
    );
    expect(withSkip).toEqual([
      { shotId: "shot-002", lockedKeyframeIds: [], videoPromptLocked: false, skipKeyframes: true }
    ]);

    const projectRoot = await seedD64Project({ name: "d64-locked-visibility" });
    const cleanAssemble = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(cleanAssemble.ok).toBe(true);
    expect(cleanAssemble.issues).toEqual([]);
    expect(cleanAssemble.lockedOverrides).toBeUndefined();
    expect(renderAssembleSummary(cleanAssemble)).not.toContain("手工锁定");

    const overridesPath = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
    await fs.outputFile(
      overridesPath,
      JSON.stringify(
        {
          version: 1,
          updatedAt: "2026-12-21T00:00:00.000Z",
          shots: {
            "shot-001": {
              deletedKeyframeIds: ["keyframe-02"],
              keyframes: [
                {
                  id: "keyframe-01",
                  syncMode: "manual-locked",
                  manualPrompt: "手工锁定关键帧提示词",
                  storedBaseSha256: "a".repeat(64),
                  promptSha256: "b".repeat(64),
                  manualUpdatedAt: "2026-12-21T00:00:00.000Z"
                },
                {
                  id: "keyframe-02",
                  syncMode: "manual-locked",
                  manualPrompt: "已删除帧"
                }
              ],
              video: {
                syncMode: "manual-locked",
                manualPrompt: "手工锁定视频提示词，无配乐、无字幕。"
              }
            },
            "shot-999": {
              video: { syncMode: "manual-locked", manualPrompt: "不存在的孤儿镜头" }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const lockedAssemble = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(lockedAssemble.ok).toBe(true);
    expect(lockedAssemble.issues).toEqual([]);
    expect(lockedAssemble.lockedOverrides).toEqual([
      {
        shotId: "shot-001",
        lockedKeyframeIds: ["keyframe-01"],
        videoPromptLocked: true,
        deletedKeyframeIds: ["keyframe-02"]
      }
    ]);
    const summary = renderAssembleSummary(lockedAssemble);
    expect(summary).toContain("手工锁定");
    expect(summary).toContain("shot-001");
    expect(summary).toContain("keyframe-01");
    expect(summary).toContain("视频提示词");
    expect(summary).not.toContain("shot-999");

    // Only skipKeyframes: true does not trigger lockedOverrides noise
    await fs.outputFile(
      overridesPath,
      JSON.stringify({ version: 1, shots: { "shot-001": { skipKeyframes: true } } }, null, 2),
      "utf8"
    );
    const skippedAssemble = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(skippedAssemble.ok).toBe(true);
    expect(skippedAssemble.lockedOverrides).toBeUndefined();
    expect(renderAssembleSummary(skippedAssemble)).not.toContain("手工锁定");
  });

  test("I-09 回归：04_关键帧生成总单快速导读剥离 (ref:...) 且 02_世界设定总表参考标记不跨实体串标", async () => {
    const projectRoot = await seedD64Project();

    // ① 在角色 00_林青.md 正文的「关键道具」段引用另一实体 @青瓷茶壶道具图 与场景 @早市场景图
    const rolePath = path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md");
    const roleOrig = await fs.readFile(rolePath, "utf8");
    await fs.writeFile(
      rolePath,
      [
        roleOrig.trimEnd(),
        "",
        "## 关键道具",
        "- 常随身携带 @青瓷茶壶道具图，并常出入 @早市场景图。",
        ""
      ].join("\n"),
      "utf8"
    );

    // ② 在分镜正文 人物与位置 / 景别与视角 中包含 [@显示名](ref:实体编号)
    const segPath = path.join(
      projectRoot,
      "03_分镜与镜头",
      "场-001_晨光早市",
      "镜头组-001_开摊",
      "镜头-001_推门见光",
      "分镜-01.md"
    );
    const segOrig = await fs.readFile(segPath, "utf8");
    const segUpdated = segOrig
      .replace(
        "- **景别与视角**：中景，平视。",
        "- **景别与视角**：中景，[@早市](ref:scn-000000000000000000000002) 入口固定机位。"
      )
      .replace(
        "- **画面与动作**：林青在早市摊前推开木门。",
        [
          "- **人物与位置**：[@林青](ref:chr-000000000000000000000001) 站在木门前，手持 [@青瓷茶壶](ref:prop-000000000000000000000003)。",
          "- **画面与动作**：[@林青](ref:chr-000000000000000000000001) 在 [@早市](ref:scn-000000000000000000000002) 摊前推开木门。"
        ].join("\n")
      );
    await fs.writeFile(segPath, segUpdated, "utf8");

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);

    // 验证 02_世界设定/00_设定总表.md：林青行只显示 @林青三视图，不串入 @青瓷茶壶道具图 / @早市场景图
    const settingOverview = await fs.readFile(path.join(projectRoot, "02_世界设定", "00_设定总表.md"), "utf8");
    const linQingRow = settingOverview.split(/\r?\n/u).find((line) => line.startsWith("| 林青 |")) ?? "";
    expect(linQingRow).toContain("@林青三视图");
    expect(linQingRow).not.toContain("@青瓷茶壶道具图");
    expect(linQingRow).not.toContain("@早市场景图");

    // 青瓷茶壶在道具分组仍正常保留自身的 @青瓷茶壶道具图
    const propRow = settingOverview.split(/\r?\n/u).find((line) => line.startsWith("| 青瓷茶壶 |")) ?? "";
    expect(propRow).toContain("@青瓷茶壶道具图");

    // 验证 04_关键帧生成/00_图片发片提示词总单.md：快速导读的主体状态与机位关系均不含 (ref:...)
    const step4Sheet = await fs.readFile(
      path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"),
      "utf8"
    );
    expect(step4Sheet).not.toContain("(ref:");
    expect(step4Sheet).toContain("- **机位关系**：中景，@早市 入口固定机位。");
    expect(step4Sheet).toContain("- **主体状态**：@林青 站在木门前，手持 @青瓷茶壶。");

    // P2-8 回归：Step 3 01_分镜总表.md 的景别与拍法、本段摘要同样剥离 (ref:...)
    const storyboardOverview = await fs.readFile(
      path.join(projectRoot, "03_分镜与镜头", "01_分镜总表.md"),
      "utf8"
    );
    expect(storyboardOverview).not.toContain("(ref:");
    expect(storyboardOverview).toContain("中景，@早市 入口固定机位。");
    expect(storyboardOverview).toContain("@林青 在 @早市 摊前推开木门。");
  });

  test("P1-6 回归：02_世界设定总表保留状态/角度参考图与多态参考映射子项（含无分隔符别名），同时继续拦截跨实体串标", async () => {
    const projectRoot = await seedD64Project({ name: "p1-6-setting-overview-variants" });

    // 1. 角色 00_林青.md：多装束参考映射子项 + ## 状态：雨夜（含括号说明的 状态参考图 与跨实体 关键道具）
    const rolePath = path.join(projectRoot, "02_世界设定", "角色", "林青", "00_林青.md");
    await fs.writeFile(
      rolePath,
      [
        "# 林青",
        "",
        "- ID：chr-000000000000000000000001",
        "- 主角色：是",
        "- 三视图引用：@林青三视图",
        "- 多装束参考映射（一图一标记，图片直接放在本对象目录内，不建 `_媒体/`）：",
        "  - `` `@林青三视图` `` → 林青_三视图_v001_c01.png",
        "  - `` `@林青雨夜三视图` `` → 预留槽位：待出图",
        "- 关键道具：携带 @青瓷茶壶道具图，常在 @早市场景图 出现。",
        "",
        "## 状态：雨夜披衣",
        "",
        "- ID：sta-000000000000000000000011",
        "- 关键道具：@青瓷茶壶道具图",
        "- 状态参考图（直接存放在主角色目录内）：`` `@老陈_雨衣三视图` `` → 预留槽位：待出图",
        ""
      ].join("\n"),
      "utf8"
    );

    // 2. 场景 00_早市.md：多机位 / 多状态参考映射子项 + ## 角度：二楼俯拍（含括号说明的 角度参考图）
    const scenePath = path.join(projectRoot, "02_世界设定", "场景", "早市", "00_早市.md");
    await fs.writeFile(
      scenePath,
      [
        "# 早市",
        "",
        "- ID：scn-000000000000000000000002",
        "- 需要场景图：是",
        "- 场景图引用：@早市场景图",
        "- 多机位 / 多状态参考映射（一图一标记，图片直接放在本对象目录内，不建 `_媒体/`）：",
        "  - `` `@早市场景图` `` → 早市_场景图_v001_c01.png",
        "  - `` `@早市雨夜场景图` `` → 预留槽位：待出图",
        "- 关联角色：常驻 @林青三视图 与 @青瓷茶壶道具图。",
        "",
        "## 角度：二楼俯拍",
        "",
        "- ID：ang-000000000000000000000012",
        "- 角度参考图（直接存放在主场景目录内）：`` `@二楼俯拍场景图` `` → 预留槽位：待出图",
        ""
      ].join("\n"),
      "utf8"
    );

    // 3. 道具 00_青瓷茶壶.md：多态参考映射子项 + ## 状态：裂纹态
    const propPath = path.join(projectRoot, "02_世界设定", "道具", "青瓷茶壶", "00_青瓷茶壶.md");
    await fs.writeFile(
      propPath,
      [
        "# 青瓷茶壶",
        "",
        "- ID：prop-000000000000000000000003",
        "- 需要道具图：是",
        "- 道具图引用：@青瓷茶壶道具图",
        "- 多态参考映射（一图一标记，图片直接放在本对象目录内，不建 `_媒体/`）：",
        "  - `` `@青瓷茶壶道具图` `` → 青瓷茶壶_道具图_v001_c01.png",
        "  - `` `@裂纹青瓷壶道具图` `` → 预留槽位：待出图",
        "- 所属角色：@林青三视图",
        ""
      ].join("\n"),
      "utf8"
    );

    // 4. 风格 00_胶片冷调.md：参考图映射子项
    const stylePath = path.join(projectRoot, "02_世界设定", "风格", "胶片冷调", "00_胶片冷调.md");
    await fs.outputFile(
      stylePath,
      [
        "# 胶片冷调",
        "",
        "- ID：sty-000000000000000000000004",
        "- 风格图引用：@胶片冷调风格图",
        "- 参考图映射（按需填写，图片直接放在本对象目录内，不建 `_媒体/`）：",
        "  - `` `@胶片冷调风格图` `` → 预留槽位：待出图",
        "  - `` `@雨夜青瓦风格图` `` → 预留槽位：待出图",
        ""
      ].join("\n"),
      "utf8"
    );

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);

    const overview = await fs.readFile(path.join(projectRoot, "02_世界设定", "00_设定总表.md"), "utf8");
    const lines = overview.split(/\r?\n/u);
    const linQingRow = lines.find((line) => line.startsWith("| 林青 |")) ?? "";
    const sceneRow = lines.find((line) => line.startsWith("| 早市 |")) ?? "";
    const propRow = lines.find((line) => line.startsWith("| 青瓷茶壶 |")) ?? "";
    const styleRow = lines.find((line) => line.startsWith("| 胶片冷调 |")) ?? "";

    // 合法别名/无分隔符 sta-/ang- 标记完整保留，跨实体串标继续拦截
    expect(linQingRow).toContain("@林青三视图");
    expect(linQingRow).toContain("@林青雨夜三视图");
    expect(linQingRow).toContain("@老陈_雨衣三视图");
    expect(linQingRow).not.toContain("@青瓷茶壶道具图");
    expect(linQingRow).not.toContain("@早市场景图");

    expect(sceneRow).toContain("@早市场景图");
    expect(sceneRow).toContain("@早市雨夜场景图");
    expect(sceneRow).toContain("@二楼俯拍场景图");
    expect(sceneRow).not.toContain("@林青三视图");
    expect(sceneRow).not.toContain("@青瓷茶壶道具图");

    expect(propRow).toContain("@青瓷茶壶道具图");
    expect(propRow).toContain("@裂纹青瓷壶道具图");
    expect(propRow).not.toContain("@林青三视图");

    expect(styleRow).toContain("@胶片冷调风格图");
    expect(styleRow).toContain("@雨夜青瓦风格图");
  });
});
