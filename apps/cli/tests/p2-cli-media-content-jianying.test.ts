// Stage 3 Wave B1b (S3-3) 回归测试：全面覆盖 U-118 ~ U-125（A02-14 ~ A02-21）。
import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  assembleContentTree,
  buildCanvasExecutionCard,
  collectShotNegativeConstraints,
  loadMaterialIndex,
  shotReferenceAssets
} from "../src/lib/content-assemble.js";
import {
  buildContentTree,
  firstHeading,
  parseContentBlocks,
  replaceContentBlockBody
} from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { discoverJianyingDir, formatJycryptoProcessOutput } from "../src/lib/jianying-draft.js";
import { extractEdlEntries } from "../src/lib/jianying-edl.js";
import { buildLibTvMediaLocations } from "../src/lib/libtv/media-bridge.js";
import { splitMarkdownTableRow } from "../src/lib/markdown-fence.js";
import { mp4DurationSeconds, mp4VideoTrackSize, wavDurationSeconds } from "../src/lib/media-duration.js";
import { importBatchMediaFiles, ingestMediaFiles } from "../src/lib/media-ingest.js";
import { pruneMediaFiles } from "../src/lib/media-prune.js";
import {
  mediaFileSha256,
  readMediaRecord,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity
} from "../src/lib/media-records.js";
import { hasValidMediaMagicForExtension } from "../src/lib/media-source-safety.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import {
  declaredReferenceAssetTokens,
  extractBoundReferenceAssets,
  extractBoundReferenceAssetsWithEntityRefs,
  extractDeclaredTokenFileLinks,
  findMissingCharacterTriViews,
  findMissingSceneReferenceImages
} from "../src/lib/reference-assets.js";
import { importProjectReference } from "../src/lib/references-library.js";
import {
  checkRoughCutPlan,
  exportMediaPack,
  refreshRoughCutPlan,
  ROUGH_CUT_PLAN_FILE
} from "../src/lib/roughcut.js";
import { parseSettingDocument, verifySettingIds } from "../src/lib/setting-models-core.js";
import {
  buildShotGraph,
  parseDispatchSheetSectionsWithDiagnostics,
  videoPromptShotNumbers
} from "../src/lib/shot-graph.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix = "avw-p2-cli-media-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function makeProject(name = "p2-proj"): Promise<{ root: string; projectRoot: string }> {
  const root = await makeTempDir("avw-p2-proj-");
  await createProject({
    targetRoot: root,
    projectName: name,
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "libtv",
    videoPlatform: "libtv"
  });
  return { root, projectRoot: path.join(root, name) };
}

function buildMinimalPngBuffer(): Buffer {
  const buf = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(8, 16);
  buf.writeUInt32BE(8, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

function buildMinimalMp4Buffer(durationMs = 3000): Buffer {
  const mvhdBody = Buffer.concat([
    Buffer.from([0x00, 0, 0, 0]),
    Buffer.alloc(8),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(1000);
      return b;
    })(),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(durationMs);
      return b;
    })()
  ]);
  const mvhd = Buffer.concat([
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(mvhdBody.length + 8);
      return b;
    })(),
    Buffer.from("mvhd", "ascii"),
    mvhdBody
  ]);
  const moovHeader = Buffer.alloc(8);
  moovHeader.writeUInt32BE(mvhd.length + 8, 0);
  moovHeader.write("moov", 4, "ascii");
  const ftyp = Buffer.alloc(16, 0);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftypisom", 4, "ascii");
  return Buffer.concat([ftyp, moovHeader, mvhd]);
}

function buildMp4WithRawMvhd(timescale: number, rawDuration: number | bigint, version: 0 | 1): Buffer {
  const mvhdBody =
    version === 1
      ? Buffer.concat([
          Buffer.from([0x01, 0, 0, 0]),
          Buffer.alloc(16),
          (() => {
            const b = Buffer.alloc(4);
            b.writeUInt32BE(timescale, 0);
            return b;
          })(),
          (() => {
            const b = Buffer.alloc(8);
            b.writeBigUInt64BE(BigInt(rawDuration), 0);
            return b;
          })()
        ])
      : Buffer.concat([
          Buffer.from([0x00, 0, 0, 0]),
          Buffer.alloc(8),
          (() => {
            const b = Buffer.alloc(4);
            b.writeUInt32BE(timescale, 0);
            return b;
          })(),
          (() => {
            const b = Buffer.alloc(4);
            b.writeUInt32BE(Number(rawDuration) >>> 0, 0);
            return b;
          })()
        ]);
  const mvhd = Buffer.concat([
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(mvhdBody.length + 8, 0);
      return b;
    })(),
    Buffer.from("mvhd", "ascii"),
    mvhdBody
  ]);
  const moovHeader = Buffer.alloc(8);
  moovHeader.writeUInt32BE(mvhd.length + 8, 0);
  moovHeader.write("moov", 4, "ascii");
  const ftyp = Buffer.alloc(16, 0);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftypisom", 4, "ascii");
  return Buffer.concat([ftyp, moovHeader, mvhd]);
}

async function seedSceneGroupShot(
  projectRoot: string,
  sceneDirName: string,
  groupDirName: string,
  shotDirName: string,
  options: {
    watchOrder?: number;
    groupOverviewText?: string;
    promptBefore?: string;
    commonRequirements?: string;
    keyframeSection?: string;
    videoSegmentText?: string;
  } = {}
): Promise<{ sceneDir: string; groupDir: string; shotDir: string }> {
  const sceneDir = path.join(projectRoot, "03_分镜与镜头", sceneDirName);
  const groupDir = path.join(sceneDir, groupDirName);
  const shotDir = path.join(groupDir, shotDirName);
  await fs.ensureDir(shotDir);

  const sceneOverviewPath = path.join(sceneDir, "00_场总览.md");
  if (!(await fs.pathExists(sceneOverviewPath))) {
    await fs.writeFile(
      sceneOverviewPath,
      `# ${sceneDirName}：测试场\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n`,
      "utf8"
    );
  }
  const groupOverviewPath = path.join(groupDir, "00_镜头组总览.md");
  await fs.writeFile(
    groupOverviewPath,
    options.groupOverviewText ??
      `# ${groupDirName}：测试组\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n`,
    "utf8"
  );
  const shotIdMatch = shotDirName.match(/镜头-(\d+[a-z]?)/iu);
  const shotNum = shotIdMatch?.[1] ?? "001";
  const shotFileName = `00_镜头-${shotNum}.md`;
  await fs.writeFile(
    path.join(shotDir, shotFileName),
    [
      `# 镜头 ${shotNum}：测试镜头`,
      "",
      `- 观看顺序：${options.watchOrder ?? 1}`,
      "- 目标时长：8 秒",
      "",
      "<!-- avw:manual:start name=视频提示词前段 -->",
      options.promptBefore ?? "参考 @老陈三视图。",
      "<!-- avw:manual:end name=视频提示词前段 -->",
      "",
      "## 六、共同要求",
      options.commonRequirements ?? "- 画面稳定连贯。",
      ""
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01",
      "",
      "## 一、本段画面与动作",
      "",
      "- 景别与视角：中景平视。",
      "- 画面与动作：老陈推门走进院子。",
      "- 分镜时长：8 秒",
      "",
      "## 二、关键帧",
      "",
      options.keyframeSection ??
        [
          "#### 关键帧 01",
          "",
          "- 对应分镜：分镜 1",
          "- 关键时刻：推门瞬间",
          "",
          "```text",
          "老陈推门进入庭院，冷晨光。",
          "```"
        ].join("\n"),
      "",
      "## 三、视频提示词",
      "",
      "```text",
      options.videoSegmentText ?? "镜头1：中景平视，老陈推门走进院子，无配乐、无字幕。",
      "```",
      ""
    ].join("\n"),
    "utf8"
  );
  return { sceneDir, groupDir, shotDir };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0).reverse()) {
    await fs.remove(dir).catch(() => undefined);
  }
});

describe("U-118: content-tree 与 reference-assets 全面跳过 Markdown 代码围栏", () => {
  test("firstHeading / parseContentBlocks / buildKeyframe 忽略围栏内的伪标题、伪区块标记与伪元数据", async () => {
    const docWithFencedH1 = [
      "```bash",
      "# 这是一行 shell 注释，不是文档标题",
      "```",
      "",
      "# 镜头 001：真正标题",
      ""
    ].join("\n");
    expect(firstHeading(docWithFencedH1)).toBe("# 镜头 001：真正标题");

    const docWithFencedBlock = [
      "\uFEFF# 说明文档",
      "",
      "<!-- avw:manual:start name=示例区 -->",
      "写法示例：",
      "```markdown",
      "<!-- avw:auto:start name=镜头总表 -->",
      "<!-- avw:auto:end name=镜头总表 -->",
      "```",
      "<!-- avw:manual:end name=示例区 -->",
      ""
    ].join("\r\n");
    const parsed = parseContentBlocks(docWithFencedBlock, "doc.md");
    expect(parsed.issues).toEqual([]);
    expect(parsed.blocks).toHaveLength(1);
    expect(parsed.blocks[0]!.name).toBe("示例区");
    const replaced = replaceContentBlockBody(docWithFencedBlock, "示例区", "新正文", "manual");
    expect(replaced).toContain("新正文");
    expect(replaced?.startsWith("\uFEFF# 说明文档\r\n")).toBe(true);

    const { projectRoot } = await makeProject("u118-kf");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001", {
      keyframeSection: [
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：推门瞬间",
        "",
        "```text",
        "对应分镜：9",
        "关键时刻：代码块里的假时刻",
        "画面里出现老陈推门。",
        "```"
      ].join("\n")
    });
    const tree = await buildContentTree(projectRoot);
    const kf = tree.shots[0]!.storyboards[0]!.document.keyframes[0]!;
    expect(kf.mappedSegment).toBe(1);
    expect(kf.moment).toBe("推门瞬间");
  });

  test("reference-assets 忽略围栏内的 ## 共同要求 与 ## 假角色 标题", () => {
    const step2Doc = [
      "# 老陈",
      "",
      "- 主角色：是",
      "",
      "```markdown",
      "## 共同要求",
      "## 假角色",
      "- 主角色：是",
      "```",
      "",
      "- 三视图引用：@老陈三视图",
      ""
    ].join("\n");
    expect(findMissingCharacterTriViews(step2Doc, { relPath: "02_世界设定/角色/老陈/00_老陈.md" })).toEqual([]);
    const declared = declaredReferenceAssetTokens(step2Doc, { relPath: "02_世界设定/角色/老陈/00_老陈.md" });
    expect(declared.map((t) => t.token)).toContain("@老陈三视图");
    expect(declared.some((t) => t.name === "假角色")).toBe(false);

    const shotDoc = [
      "## 正文",
      "```markdown",
      "## 负面约束",
      "```",
      "本镜绑定 @老陈三视图。",
      ""
    ].join("\n");
    const bound = extractBoundReferenceAssets(shotDoc, { step: 5, excludeSections: true });
    expect(bound.map((t) => t.token)).toEqual(["@老陈三视图"]);
  });
});

describe("U-119: 跨场同号镜头组隔离、videoPromptShotNumbers 限定可复制提示词、未闭合 dispatch 显式上报", () => {
  test("跨场同号 镜头组-001 在 shot-graph 与 media-bridge 中互不覆盖", async () => {
    const { projectRoot } = await makeProject("u119-groups");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001", {
      watchOrder: 1,
      groupOverviewText: "# 镜头组-001：第一场组\n\n第一场独有组说明。\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n"
    });
    await seedSceneGroupShot(projectRoot, "场-002", "镜头组-001", "镜头-002", {
      watchOrder: 2,
      groupOverviewText: "# 镜头组-001：第二场组\n\n第二场独有组说明。\n\n<!-- avw:auto:start name=组镜头表 -->\n<!-- avw:auto:end name=组镜头表 -->\n"
    });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const graph = await buildShotGraph(projectRoot);
    expect(graph.groups).toHaveLength(2);
    const s1Group = graph.groups.find((g) => g.sceneId === "scene-001" && g.id === "group-001");
    const s2Group = graph.groups.find((g) => g.sceneId === "scene-002" && g.id === "group-001");
    expect(s1Group?.description?.content).toContain("第一场独有组说明");
    expect(s2Group?.description?.content).toContain("第二场独有组说明");
    expect(s1Group?.shots.map((s) => s.id)).toEqual(["shot-001"]);
    expect(s2Group?.shots.map((s) => s.id)).toEqual(["shot-002"]);

    const locations = await buildLibTvMediaLocations(projectRoot);
    expect(locations.groupsBySceneAndId?.get("scene-001/group-001")?.sceneDirectory).toBe("场-001");
    expect(locations.groupsBySceneAndId?.get("scene-002/group-001")?.sceneDirectory).toBe("场-002");
  });

  test("videoPromptShotNumbers 仅扫描可复制提示词并兼容纯文本；未闭合 avw:dispatch 被捕获并由 verify 报错", async () => {
    const step5Section = [
      "### 可复制提示词",
      "```text",
      "镜头1：中景平视，老陈推门。",
      "镜头2：近景特写，手里拿着铜铃。",
      "```",
      "",
      "### 负面约束",
      "镜头9：不要在画面里出现多余水印。",
      "",
      "### 参考映射",
      "镜头8：仅说明示例。"
    ].join("\n");
    expect(videoPromptShotNumbers(step5Section)).toEqual([1, 2]);
    expect(videoPromptShotNumbers("镜头1：全景\n镜头2: 近景\n镜头4：特写\n")).toEqual([1, 2, 4]);

    const { projectRoot } = await makeProject("u119-dispatch");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001");
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });

    const sheetPath = path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md");
    const rawSheet = await fs.readFile(sheetPath, "utf8");
    const modified = [
      rawSheet,
      "```markdown",
      "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-999 -->",
      "围栏内示例不应触发",
      "```",
      "",
      "<!-- avw:dispatch:start kind=video scene=scene-001 group=group-001 shot=shot-009 -->",
      "缺少闭合标记的尾部条目"
    ].join("\n");
    await fs.writeFile(sheetPath, modified, "utf8");

    const parsed = await parseDispatchSheetSectionsWithDiagnostics(projectRoot, 5);
    expect(parsed.sections.some((s) => s.shotId === "shot-999")).toBe(false);
    expect(parsed.unclosedMarkers).toHaveLength(1);
    expect(parsed.unclosedMarkers[0]!.shotId).toBe("shot-009");

    const verification = await verifyProject({
      projectRoot,
      ide: "codex",
      pack: "official-ai-video",
      step: 5
    });
    expect(
      verification.issues.some((i) => i.code === "content-block-marker-invalid" && i.message.includes("shot-009"))
    ).toBe(true);
  });
});

describe("U-120: Step 2 加粗键名、无后缀实体引用归一化去重与跨实体路径解析", () => {
  test("加粗键名 - **ID** / - **主角色** / - **需要场景图** 正确被设定校验、参考资产与 prompt-linter 识别", async () => {
    const chrId = "chr-111111111111111111111111";
    const scnId = "scn-222222222222222222222222";
    const chrDoc = [
      "# 老陈",
      "",
      `- **ID**：${chrId}`,
      "- **主角色**：是",
      "- **说话方式**：略带东北口音",
      ""
    ].join("\n");
    const scnDoc = [
      "# 老宅院落",
      "",
      `- **ID**：${scnId}`,
      "- **需要场景图**：是",
      ""
    ].join("\n");

    const parsedChr = parseSettingDocument(chrDoc, "02_世界设定/角色/老陈/00_老陈.md");
    expect(parsedChr.items[0]?.id).toBe(chrId);
    expect(verifySettingIds([
      { relPath: "02_世界设定/角色/老陈/00_老陈.md", content: chrDoc },
      { relPath: "02_世界设定/场景/老宅院落/00_老宅院落.md", content: scnDoc }
    ])).toEqual([]);

    expect(findMissingCharacterTriViews(chrDoc, { relPath: "02_世界设定/角色/老陈/00_老陈.md" })).toHaveLength(1);
    expect(findMissingSceneReferenceImages(scnDoc, { relPath: "02_世界设定/场景/老宅院落/00_老宅院落.md" })).toHaveLength(1);

    // 验证 prompt-linter 通过加粗 **主角色** 识别主角色并检测遗漏
    const { projectRoot } = await makeProject("u120-bold");
    await fs.outputFile(path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"), chrDoc, "utf8");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001", {
      promptBefore: "无人物。",
      videoSegmentText: "镜头1：空院子静景，无配乐、无字幕。"
    });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const lint = await lintProjectPrompts({ projectRoot, config: null });
    const allLintFindings = [...lint.issues, ...lint.warnings];
    expect(allLintFindings.some((i) => i.code === "prompt-body-drift" && i.message.includes("老陈"))).toBe(true);
  });

  test("无后缀 [@老陈](ref:chr-001) 归一为 @老陈三视图：不重复占槽、能命本地文件与已知瑕疵；跨实体路径不重复拼接", async () => {
    const deduped = extractBoundReferenceAssetsWithEntityRefs(
      "前段引用 @老陈三视图，正文再次提到 [@老陈](ref:chr-001)。",
      { step: 5, excludeSections: true }
    );
    expect(deduped.map((t) => t.token)).toEqual(["@老陈三视图"]);

    const propDoc = "- `@老宅背景场景图` → `02_世界设定/场景/老宅/bg.png`\n";
    const links = extractDeclaredTokenFileLinks(propDoc, "02_世界设定/道具/铜铃/00_铜铃.md");
    expect(links.get("@老宅背景场景图")).toBe("02_世界设定/场景/老宅/bg.png");

    const { projectRoot } = await makeProject("u120-entity-card");
    const roleMd = [
      "# 老陈",
      "",
      "- **ID**：chr-333333333333333333333333",
      "- **主角色**：是",
      "- 三视图引用：`@老陈三视图` → `老陈_三视图_v001_c01.png`",
      "- 画面中必须避免的内容：禁止出现现代眼镜",
      ""
    ].join("\n");
    await fs.outputFile(path.join(projectRoot, "02_世界设定/角色/老陈/00_老陈.md"), roleMd, "utf8");
    await fs.outputFile(
      path.join(projectRoot, "02_世界设定/角色/老陈/老陈_三视图_v001_c01.png"),
      buildMinimalPngBuffer()
    );
    const propMd = [
      "# 青伞",
      "",
      "- **ID**：prop-444444444444444444444444",
      ""
    ].join("\n");
    await fs.outputFile(path.join(projectRoot, "02_世界设定/道具/青伞/00_青伞.md"), propMd, "utf8");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001", {
      promptBefore: "本镜使用 [@老陈](ref:chr-333333333333333333333333) 与 [@青伞](ref:prop-444444444444444444444444) 固定外观。"
    });
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const tree = await buildContentTree(projectRoot);
    const index = await loadMaterialIndex(projectRoot);
    const shot = tree.shots[0]!;
    expect(shotReferenceAssets(shot, index).map((a) => a.token)).toEqual(["@老陈三视图", "@青伞"]);
    const card = buildCanvasExecutionCard(shot, index);
    expect(card.uploadSlots[0]?.token).toBe("@老陈三视图");
    expect(card.uploadSlots[0]?.filePath).toBe("02_世界设定/角色/老陈/老陈_三视图_v001_c01.png");
    expect(card.uploadSlots[1]?.token).toBe("@青伞");
    const negs = collectShotNegativeConstraints(shot, index);
    expect(negs.merged.some((line) => line.includes("现代眼镜"))).toBe(true);

    // 未在 Step 2 声明道具图的 [@青伞] 不得在 04/05 总单被伪造为 @青伞道具图，且 verify 零 undeclared-reference-asset
    const step4Sheet = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    const step5Sheet = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(step4Sheet).not.toContain("@青伞道具图");
    expect(step5Sheet).not.toContain("@青伞道具图");
    const check = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video", step: 5 });
    expect(check.issues.filter((i) => i.code === "undeclared-reference-asset")).toEqual([]);
  });
});

describe("U-121: Markdown 表格转义竖线、粗剪非法序号报错、exportMediaPack 软链预检与 media-prune EBUSY 隔离", () => {
  test("splitMarkdownTableRow 正确处理 \\| 与 \\\\|；Step 2 道具表含 \\| 不发生列右移", async () => {
    expect(splitMarkdownTableRow("| a \\| b | c \\\\| d |")).toEqual(["a | b", "c \\\\", "d"]);
    expect(splitMarkdownTableRow("| 1 | 2 | 3 \\|")).toEqual(["1", "2", "3 |"]);
    expect(splitMarkdownTableRow("| x \\\\\\| y | z \\\\|")).toEqual(["x \\\\| y", "z \\\\"]);

    const { projectRoot } = await makeProject("u121-table");
    const propMd = [
      "# 道具总表",
      "",
      "| 道具标记 | 描述 | 画面中必须避免的内容 |",
      "| --- | --- | --- |",
      "| `@铜铃道具图` | 铜铃 \\| 挂红绳 | 不要出现塑料反光 |",
      ""
    ].join("\n");
    await fs.outputFile(path.join(projectRoot, "02_世界设定/道具/铜铃/00_铜铃.md"), propMd, "utf8");
    const index = await loadMaterialIndex(projectRoot);
    expect(index.step2AssetDefects?.get("@铜铃道具图")).toEqual(["不要出现塑料反光"]);
  });

  test("roughcut 明确报非法成片顺序号，exportMediaPack 在 ensureDir 前拦截符号链接 outDir", async () => {
    const { root, projectRoot } = await makeProject("u121-roughcut");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001");
    await refreshRoughCutPlan(projectRoot);

    const planAbs = path.join(projectRoot, ROUGH_CUT_PLAN_FILE);
    const planRaw = await fs.readFile(planAbs, "utf8");
    const planMutated = planRaw.replace(
      "| 1 | 1 | 场-001/镜头组-001/镜头-001 |",
      "| 0 | 1 | 场-001/镜头组-001/镜头-001 |"
    );
    expect(planMutated).not.toBe(planRaw);
    await fs.writeFile(planAbs, planMutated, "utf8");
    const checked = await checkRoughCutPlan(projectRoot);
    expect(checked.ok).toBe(false);
    expect(checked.issues.some((i) => i.code === "roughcut-plan-mismatch" && i.message.includes("无效"))).toBe(true);
    expect(checked.issues.some((i) => i.message.includes("顺序表缺少镜头"))).toBe(false);

    // 恢复合法顺序表后测试 symlink outDir 被 pre-ensureDir 拦截
    await refreshRoughCutPlan(projectRoot);
    const realOutside = path.join(root, "real-out-target");
    await fs.ensureDir(realOutside);
    const linkOutDir = path.join(root, "symlink-out");
    await fs.symlink(realOutside, linkOutDir, process.platform === "win32" ? "junction" : "dir");

    const packRes = await exportMediaPack(projectRoot, linkOutDir);
    expect(packRes.ok).toBe(false);
    expect(packRes.issues.some((i) => i.code === "media-pack-conflict" && i.message.includes("符号链接"))).toBe(true);
    expect(await fs.readdir(realOutside)).toEqual([]);
  });

  test("media-prune 遇单文件 EBUSY 时保留该候选为 downloaded 并继续清理后续候选与记录", async () => {
    const { projectRoot } = await makeProject("u121-prune-ebusy");
    const dir1 = "02_世界设定/角色/甲";
    const dir2 = "02_世界设定/角色/乙";
    const f1 = "甲_三视图_v001_c01.png";
    const f2 = "甲_三视图_v002_c01.png";
    const f3 = "乙_三视图_v001_c01.png";
    const p1 = path.join(projectRoot, dir1, f1);
    const p2 = path.join(projectRoot, dir1, f2);
    const p3 = path.join(projectRoot, dir2, f3);
    await fs.outputFile(p1, buildMinimalPngBuffer());
    await fs.outputFile(p2, buildMinimalPngBuffer());
    await fs.outputFile(p3, buildMinimalPngBuffer());

    const id1: MediaIdentity = { category: "character", objectId: "甲", purpose: "三视图", mediaDir: dir1 };
    const id2: MediaIdentity = { category: "character", objectId: "乙", purpose: "三视图", mediaDir: dir2 };
    const makeCand = (fileName: string, version: number, mediaDir: string): MediaCandidateRecord => ({
      version,
      candidate: 1,
      fileName,
      mediaDir,
      platformStatus: "completed",
      downloadStatus: "downloaded",
      reviewStatus: "rejected",
      selected: false,
      bytes: 33,
      sha256: mediaFileSha256(buildMinimalPngBuffer())
    });
    await writeMediaRecord(projectRoot, {
      identity: id1,
      displayName: "甲",
      source: "generated",
      candidates: [makeCand(f1, 1, dir1), makeCand(f2, 2, dir1)],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    await writeMediaRecord(projectRoot, {
      identity: id2,
      displayName: "乙",
      source: "generated",
      candidates: [makeCand(f3, 1, dir2)],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    const origUnlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async (target: Parameters<typeof fs.unlink>[0]) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(p1).toLowerCase()) {
        const err = new Error("resource busy or locked") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origUnlink(target);
    });

    const res = await pruneMediaFiles({ projectRoot });
    expect(res.items.map((i) => i.candidate.fileName).sort()).toEqual([f2, f3].sort());
    expect(res.skipped.some((s) => s.includes(f1) && s.includes("EBUSY"))).toBe(true);
    expect(await fs.pathExists(p1)).toBe(true);
    expect(await fs.pathExists(p2)).toBe(false);
    expect(await fs.pathExists(p3)).toBe(false);

    const rec1 = await readMediaRecord(projectRoot, id1);
    expect(rec1?.candidates.find((c) => c.fileName === f1)?.downloadStatus).toBe("downloaded");
    expect(rec1?.candidates.find((c) => c.fileName === f2)?.downloadStatus).toBe("pruned");
    const rec2 = await readMediaRecord(projectRoot, id2);
    expect(rec2?.candidates.find((c) => c.fileName === f3)?.downloadStatus).toBe("pruned");
  });
});

describe("U-122: media-duration 过滤 MP4/fMP4 未定长哨兵值与 MP4/WAV 循环迭代上限", () => {
  test("拒绝 mvhd v0=0xffffffff / v1=0xffffffffffffffffn / 溢出时长，并快速拦截海量空 box/chunk", async () => {
    const dir = await makeTempDir("avw-u122-dur-");
    const v0Unknown = path.join(dir, "v0-unknown.mp4");
    const v1Unknown = path.join(dir, "v1-unknown.mp4");
    const v1Overflow = path.join(dir, "v1-overflow.mp4");
    const v1ValidHighScale = path.join(dir, "v1-valid.mp4");
    await fs.writeFile(v0Unknown, buildMp4WithRawMvhd(1000, 0xffffffff, 0));
    await fs.writeFile(v1Unknown, buildMp4WithRawMvhd(1000, 0xffffffffffffffffn, 1));
    await fs.writeFile(v1Overflow, buildMp4WithRawMvhd(1, 10_000_000_000n, 1));
    await fs.writeFile(v1ValidHighScale, buildMp4WithRawMvhd(90_000, 90_000n * 12n + 45_000n, 1));

    expect(mp4DurationSeconds(v0Unknown)).toBeUndefined();
    expect(mp4DurationSeconds(v1Unknown)).toBeUndefined();
    expect(mp4DurationSeconds(v1Overflow)).toBeUndefined();
    expect(mp4DurationSeconds(v1ValidHighScale)).toBeCloseTo(12.5, 6);

    // 6000 个 8 字节空 free box 位于合法 moov 之前 -> 超过 4096 迭代上限应立刻返回 undefined
    const freeBox = Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]);
    const bombMp4 = path.join(dir, "box-bomb.mp4");
    await fs.writeFile(bombMp4, Buffer.concat([...Array(6000).fill(freeBox), buildMinimalMp4Buffer(4000)]));
    expect(mp4DurationSeconds(bombMp4)).toBeUndefined();
    expect(mp4VideoTrackSize(bombMp4)).toBeUndefined();

    // 6000 个 8 字节空 JUNK chunk 的 WAV -> 超过 4096 迭代上限立刻返回 undefined
    const junkChunk = Buffer.from([0x4a, 0x55, 0x4e, 0x4b, 0, 0, 0, 0]);
    const riffHead = Buffer.alloc(12);
    riffHead.write("RIFF", 0, "ascii");
    riffHead.writeUInt32LE(4 + 6000 * 8, 4);
    riffHead.write("WAVE", 8, "ascii");
    const bombWav = path.join(dir, "chunk-bomb.wav");
    await fs.writeFile(bombWav, Buffer.concat([riffHead, ...Array(6000).fill(junkChunk)]));
    expect(wavDurationSeconds(bombWav)).toBeUndefined();
  });
});

describe("U-123: jianying-draft 探测 JianyingPro\\Apps\\<version> 与 runJycrypto 错误诊断", () => {
  test("discoverJianyingDir 探测标准 Apps 子目录并选出最高版本号；formatJycryptoProcessOutput 保留超时/信号信息", async () => {
    const fakeLocal = await makeTempDir("avw-u123-jy-");
    const oldRootVer = path.join(fakeLocal, "JianyingPro", "10.0.0.1");
    const appsNewVer = path.join(fakeLocal, "JianyingPro", "Apps", "11.6.0.14552");
    await fs.outputFile(path.join(oldRootVer, "videoeditor.dll"), "dll");
    await fs.outputFile(path.join(appsNewVer, "videoeditor.dll"), "dll");

    const origEnvDir = process.env["AVW_JIANYING_DIR"];
    const origLocal = process.env["LOCALAPPDATA"];
    try {
      delete process.env["AVW_JIANYING_DIR"];
      process.env["LOCALAPPDATA"] = fakeLocal;
      expect(discoverJianyingDir()).toBe(appsNewVer);
    } finally {
      if (origEnvDir === undefined) delete process.env["AVW_JIANYING_DIR"];
      else process.env["AVW_JIANYING_DIR"] = origEnvDir;
      if (origLocal === undefined) delete process.env["LOCALAPPDATA"];
      else process.env["LOCALAPPDATA"] = origLocal;
    }

    const timeoutErr = new Error("spawnSync jycrypto.exe ETIMEDOUT") as NodeJS.ErrnoException;
    timeoutErr.code = "ETIMEDOUT";
    const formatted = formatJycryptoProcessOutput({
      stdout: "",
      stderr: "",
      status: null,
      signal: "SIGTERM",
      error: timeoutErr
    });
    expect(formatted).toContain("ETIMEDOUT");
    expect(formatted).toContain("SIGTERM");
  });
});

describe("U-124: jianying-edl 同优先级同类别多条独立后期指令不被误杀", () => {
  test("同一镜头「六、共同要求」里的两条独立黑场/切黑操作全部保留，低优先级重复仍被去重", async () => {
    const { projectRoot } = await makeProject("u124-edl");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001", {
      commonRequirements: [
        "- 开头黑场渐亮 1.5 秒，由剪映后期完成。",
        "- 结尾硬切黑 0.5 秒，由剪映后期完成。",
        "- 结尾硬切黑 0.5 秒，由剪映后期完成。"
      ].join("\n")
    });
    await fs.writeFile(
      path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
      "# 场-001：测试\n\n## 这一场讲什么\n\n镜头-001 开头有黑场渐亮，由后期剪辑软件完成。\n\n<!-- avw:auto:start name=场镜头组表 -->\n<!-- avw:auto:end name=场镜头组表 -->\n",
      "utf8"
    );

    const tree = await buildContentTree(projectRoot);
    const entries = await extractEdlEntries(projectRoot, tree);
    const blackCutEntries = entries.filter((e) => e.shotId === "shot-001" && e.category === "黑场/渐亮/切黑");
    expect(blackCutEntries).toHaveLength(2);
    expect(blackCutEntries.some((e) => e.description.includes("开头黑场渐亮"))).toBe(true);
    expect(blackCutEntries.some((e) => e.description.includes("结尾硬切黑"))).toBe(true);
  });
});

describe("U-125: media-ingest 预校验防孤儿与外部 --report 软链拦截；references-library 托管目录屏蔽与魔数校验", () => {
  test("ingestMediaFiles 第二个文件校验失败时不残留第一个孤儿文件；importBatchMediaFiles 拒绝通过软链写外部 --report", async () => {
    const { root, projectRoot } = await makeProject("u125-ingest");
    await seedSceneGroupShot(projectRoot, "场-001", "镜头组-001", "镜头-001");

    const extDir = path.join(root, "ext-inputs");
    await fs.ensureDir(extDir);
    const goodMp4 = path.join(extDir, "a.mp4");
    const badMp4 = path.join(extDir, "bad.mp4");
    await fs.writeFile(goodMp4, buildMinimalMp4Buffer(3000));
    await fs.writeFile(badMp4, "not-a-real-mp4-video", "utf8");

    await expect(
      ingestMediaFiles({
        projectRoot,
        targets: ["镜头-001"],
        files: [goodMp4, badMp4]
      })
    ).rejects.toThrow(/魔数|校验失败/u);

    const shotVideoDir = path.join(projectRoot, "05_视频生成", "场-001", "镜头组-001", "镜头-001");
    expect(await fs.pathExists(shotVideoDir)).toBe(false);

    // 外部 --report 经过符号链接目录必须被拒绝
    const batchDir = path.join(root, "batch-src");
    await fs.ensureDir(batchDir);
    await fs.writeFile(path.join(batchDir, "镜头-001.mp4"), buildMinimalMp4Buffer(3000));

    const realReportTarget = path.join(root, "real-report-dir");
    await fs.ensureDir(realReportTarget);
    const linkReportDir = path.join(root, "link-report-dir");
    await fs.symlink(realReportTarget, linkReportDir, process.platform === "win32" ? "junction" : "dir");

    await expect(
      importBatchMediaFiles({
        projectRoot,
        sourceDir: batchDir,
        reportPath: path.join(linkReportDir, "out.md")
      })
    ).rejects.toThrow(/符号链接/u);
    expect(await fs.pathExists(path.join(realReportTarget, "out.md"))).toBe(false);
  });

  test("references-library 拦截项目根/02_世界设定/AGENTS.md 自收编，并校验图片/视频魔数（含 .mov 收紧）", async () => {
    const { root, projectRoot } = await makeProject("u125-ref");

    await expect(importProjectReference(projectRoot, { source: projectRoot })).rejects.toThrow(/套娃|已位于/u);
    await expect(
      importProjectReference(projectRoot, { source: path.join(projectRoot, "02_世界设定") })
    ).rejects.toThrow(/套娃|已位于/u);
    await expect(
      importProjectReference(projectRoot, { source: path.join(projectRoot, "AGENTS.md") })
    ).rejects.toThrow(/套娃|已位于/u);

    const extDir = path.join(root, "ref-ext");
    await fs.ensureDir(extDir);
    const spoofedPng = path.join(extDir, "spoofed.png");
    const realPng = path.join(extDir, "real.png");
    await fs.writeFile(spoofedPng, "#!/bin/sh\necho fake\n", "utf8");
    await fs.writeFile(realPng, buildMinimalPngBuffer());

    // 单文件模式拒收伪装图片
    await expect(importProjectReference(projectRoot, { source: spoofedPng })).rejects.toThrow(/魔数/u);

    // 目录扫描模式跳过伪装图片、正常导入合法图片
    const folderRes = await importProjectReference(projectRoot, { source: extDir });
    expect(folderRes.importedCount).toBe(1);
    expect(folderRes.items[0]?.record.fileName).toBe("real.png");
    expect(folderRes.skipped.some((s) => s.fileName === "spoofed.png")).toBe(true);

    // .mov 拒绝 free/skip/wide 伪造头，接受合法 ftyp/moov/mdat
    const makeAtom = (size: number, atom: string) => {
      const b = Buffer.alloc(16, 0);
      b.writeUInt32BE(size, 0);
      b.write(atom, 4, "ascii");
      return b;
    };
    expect(hasValidMediaMagicForExtension(makeAtom(16, "free"), ".mov")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(16, "wide"), ".mov")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(4, "ftyp"), ".mp4")).toBe(false);
    expect(hasValidMediaMagicForExtension(makeAtom(20, "ftyp"), ".mp4")).toBe(true);
    expect(hasValidMediaMagicForExtension(makeAtom(20, "moov"), ".mov")).toBe(true);
  });
});
