import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "fs-extra";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import {
  assembleContentTree,
  buildCanvasExecutionCard,
  checkContentConsistency,
  collectLockedPromptOverrides,
  collectShotNegativeConstraints,
  loadMaterialIndex,
  readShotOverridesForAssemble,
  renderStep4PromptSheet,
  renderStep4Section,
  renderStep5PromptSheet,
  renderStep5Section,
  type ShotOverridesForAssemble
} from "../src/lib/content-assemble.js";
import {
  assembleShotVideoPrompt,
  buildContentTree,
  findContentBlock,
  getContentBlockBody,
  parseContentBlocks,
  parseSingleFileShot,
  parseStoryboardDocument,
  renderAutoBlock,
  renderManualBlock,
  replaceContentBlockBody,
  unwrapFencedBlock
} from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { isSupplementalEntityDocumentPath, parseSettingDocument, verifySettingIds } from "../src/lib/setting-models-core.js";
import { resolveSettingEntityDir } from "../src/lib/setting-models.js";
import { linkedStepFiles, resolveProjectMarkdownLink, type ShotGraphFile } from "../src/lib/shot-graph.js";
import { parseYaml, stringifyYaml } from "../src/lib/yaml.js";

const cliRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliRoot, "..", "..");
const bundleOutDir = path.join(cliRoot, "dist-overnight-f1a-test");
const FENCE = "```";
const FOUR_TICKS = "````";
const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

let cliEntry = "";
const tempRoots: string[] = [];

beforeAll(async () => {
  await fs.remove(bundleOutDir);
  await build({
    cwd: cliRoot,
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    outDir: bundleOutDir,
    silent: true,
    target: "es2022",
    tsconfig: "tsconfig.json"
  } as any);
  cliEntry = path.join(bundleOutDir, "index.js");
}, 60_000);

afterAll(async () => {
  await fs.remove(bundleOutDir);
});

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function createContentProject(options?: { singleFileShot?: boolean }): Promise<string> {
  const root = await createTempDir("cranefilm-f1a-core-");
  await createProject({
    targetRoot: root,
    projectName: "f1a-test-project",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "gpt-image-2",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "f1a-test-project");
  if (options?.singleFileShot) {
    const configPath = path.join(projectRoot, "project.config.yaml");
    const parsed = parseYaml(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    const workflow = (parsed.workflow ?? {}) as Record<string, unknown>;
    workflow.single_file_shot = true;
    parsed.workflow = workflow;
    await fs.writeFile(configPath, stringifyYaml(parsed), "utf8");
  }
  return projectRoot;
}

async function writeProjectFile(projectRoot: string, relPath: string, content: string | Buffer): Promise<void> {
  const absPath = path.join(projectRoot, ...relPath.split("/"));
  await fs.ensureDir(path.dirname(absPath));
  if (typeof content === "string") {
    await fs.writeFile(absPath, content, "utf8");
  } else {
    await fs.writeFile(absPath, content);
  }
}

async function seedSingleShot(
  projectRoot: string,
  segments: Array<{ number: number; videoPrompt: string; withKeyframe?: boolean; refs?: string }>
): Promise<void> {
  const sceneDir = "03_分镜与镜头/场-001_早市";
  const groupDir = `${sceneDir}/镜头组-001_开摊`;
  const shotDir = `${groupDir}/镜头-001_推门`;
  await writeProjectFile(projectRoot, `${sceneDir}/00_场总览.md`, "# 场-001：早市\n");
  await writeProjectFile(projectRoot, `${groupDir}/00_镜头组总览.md`, "# 镜头组-001：开摊\n");
  await writeProjectFile(
    projectRoot,
    `${shotDir}/00_镜头-001_推门.md`,
    [
      "# 镜头-001：推门",
      "",
      "- 观看顺序：1",
      "- 目标时长：15 秒",
      ""
    ].join("\n")
  );
  for (const seg of segments) {
    const pad = String(seg.number).padStart(2, "0");
    const lines = [
      `# 分镜-${pad}：第 ${seg.number} 段`,
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景。",
      "- **画面与动作**：阿岚推门而出。",
      ...(seg.refs ? [`- **参考资产**：${seg.refs}`] : []),
      "",
      "## 二、关键帧",
      ""
    ];
    if (seg.withKeyframe !== false) {
      lines.push(
        `### 关键帧 ${pad}`,
        "",
        `- 对应分镜：分镜 ${seg.number}`,
        "- 关键时刻：推门瞬间",
        "",
        `${FENCE}text`,
        `第 ${seg.number} 帧画面`,
        FENCE,
        ""
      );
    }
    lines.push(
      "## 三、视频提示词",
      "",
      `${FENCE}text`,
      seg.videoPrompt,
      FENCE,
      ""
    );
    await writeProjectFile(projectRoot, `${shotDir}/分镜-${pad}.md`, lines.join("\n"));
  }
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.stdin.end();
    child.on("close", (code) => {
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

describe("D12a-01: shot-overrides.json BOM & nested validation", () => {
  test("preserves locked overrides when shot-overrides.json starts with UTF-8 BOM", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [{ number: 1, videoPrompt: "镜头1：推开木门。" }]);
    const bomOverrides =
      "\uFEFF" +
      JSON.stringify({
        version: 1,
        shots: {
          "shot-001": {
            keyframes: [{ id: "keyframe-01", syncMode: "manual", manualPrompt: "手工锁定关键帧" }],
            video: { syncMode: "manual", manualPrompt: "手工锁定视频提示词" }
          }
        }
      });
    await writeProjectFile(projectRoot, ".cranefilm/shot-overrides.json", bomOverrides);

    const readBack = await readShotOverridesForAssemble(projectRoot);
    expect(readBack).not.toBeNull();
    expect(collectLockedPromptOverrides(readBack)).toEqual([
      { shotId: "shot-001", lockedKeyframeIds: ["keyframe-01"], videoPromptLocked: true }
    ]);

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);
    expect(assembled.lockedOverrides).toEqual([
      { shotId: "shot-001", lockedKeyframeIds: ["keyframe-01"], videoPromptLocked: true }
    ]);
    const step5 = await fs.readFile(path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"), "utf8");
    expect(step5).toContain("手工锁定视频提示词");
  });

  test("degrades cleanly without throwing or writing on malformed nested override fields", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [{ number: 1, videoPrompt: "镜头1：推开木门。" }]);
    const malformedText = JSON.stringify({
      version: 1,
      shots: {
        "shot-001": {
          deletedKeyframeIds: "keyframe-01",
          keyframes: {},
          video: {
            model: 99,
            modeType: false,
            styleLimit: {},
            tailStyle: [],
            soundConstraints: null,
            manualPrompt: 42,
            referenceOrder: "bad"
          }
        },
        "shot-002": {
          keyframes: [
            {
              id: "keyframe-01",
              avoidTerms: [123, "水印", null],
              manualPrompt: 42,
              referenceOrder: "bad",
              platform: 7,
              model: {}
            }
          ]
        },
        "shot-bad": "not-an-object"
      }
    });
    const overrideAbs = path.join(projectRoot, ".cranefilm", "shot-overrides.json");
    await writeProjectFile(projectRoot, ".cranefilm/shot-overrides.json", malformedText);

    const sanitized = await readShotOverridesForAssemble(projectRoot);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.shots["shot-bad"]).toBeUndefined();
    expect(sanitized?.shots["shot-001"]?.deletedKeyframeIds).toBeUndefined();
    expect(sanitized?.shots["shot-001"]?.keyframes).toBeUndefined();
    expect(sanitized?.shots["shot-001"]?.video?.manualPrompt).toBeUndefined();
    expect(sanitized?.shots["shot-002"]?.keyframes?.[0]?.avoidTerms).toEqual(["水印"]);

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(true);
    const checked = await checkContentConsistency(projectRoot);
    expect(checked.issues).toEqual([]);

    // Also verify direct in-memory calls with unsanitized malformed objects do not throw
    const rawMalformed = JSON.parse(malformedText) as ShotOverridesForAssemble;
    expect(collectLockedPromptOverrides(rawMalformed)).toEqual([]);
    const tree = await buildContentTree(projectRoot);
    const index = await loadMaterialIndex(projectRoot);
    const shot = tree.shots[0]!;
    expect(() =>
      buildCanvasExecutionCard(shot, index, rawMalformed.shots["shot-001"])
    ).not.toThrow();
    expect(() =>
      renderStep4Section(shot, shot.storyboards[0]!.relPath, "keyframe-01", "gpt-image-2", index, {
        override: (rawMalformed.shots["shot-002"]!.keyframes as any)[0]
      })
    ).not.toThrow();
    expect(() =>
      renderStep5Section(shot, "seedance", index, {
        override: rawMalformed.shots["shot-001"]!.video,
        shotOverride: rawMalformed.shots["shot-001"]
      })
    ).not.toThrow();
    expect(() => renderStep4PromptSheet(tree, null, index, rawMalformed)).not.toThrow();
    expect(() => renderStep5PromptSheet(tree, null, index, rawMalformed)).not.toThrow();

    // Zero disk writes to shot-overrides.json
    expect(await fs.readFile(overrideAbs, "utf8")).toBe(malformedText);
  });
});

describe("D12a-02: CommonMark-aware fenced code block parsing", () => {
  test("unwrapFencedBlock preserves multi-block input and handles tilde & nested fences", () => {
    const twoBlocks = `${FENCE}text\nfirst\n${FENCE}\n\n${FENCE}text\nsecond\n${FENCE}`;
    expect(unwrapFencedBlock(twoBlocks)).toBe(twoBlocks);

    expect(unwrapFencedBlock("~~~text\n波浪线内容\n~~~")).toBe("波浪线内容");

    const nested = `${FOUR_TICKS}md\n${FENCE}text\n内层\n${FENCE}\n${FOUR_TICKS}`;
    expect(unwrapFencedBlock(nested)).toBe(`${FENCE}text\n内层\n${FENCE}`);
  });

  test("parseStoryboardDocument handles tilde fences, nested fences, and inline backticks in keyframes", () => {
    const md = [
      "# 分镜-01：围栏测试",
      "",
      "## 一、本段正文（画面与动作）",
      "",
      "- **景别与视角**：中景。",
      "",
      "## 二、关键帧",
      "",
      "### 关键帧 01",
      "",
      `- 关键时刻：用 ${FENCE}示例${FENCE} 标注`,
      "",
      `${FOUR_TICKS}md`,
      `${FENCE}text`,
      "内层代码块",
      `${FENCE}`,
      FOUR_TICKS,
      "",
      "### 关键帧 02",
      "",
      "- 关键时刻：第二个关键帧",
      "",
      "~~~text",
      "波浪线关键帧提示词",
      "~~~",
      "",
      "## 三、视频提示词",
      "",
      "~~~text",
      "镜头1：波浪线视频提示词",
      "~~~",
      ""
    ].join("\n");

    const parsed = parseStoryboardDocument("03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", md);
    expect(parsed.keyframes).toHaveLength(2);
    expect(parsed.keyframes[0]?.prompt).toBe(`${FENCE}text\n内层代码块\n${FENCE}`);
    expect(parsed.keyframes[1]?.prompt).toBe("波浪线关键帧提示词");
    expect(parsed.videoPromptSegment).toBe("镜头1：波浪线视频提示词");
  });

  test("parseSingleFileShot keeps parsing subsequent segments after inline backticks and nested fences", () => {
    const md = [
      "# 镜头-001：单文件测试",
      "",
      "### 分镜 1",
      "",
      `- **画面与动作**：参考 ${FENCE}示例${FENCE}`,
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `${FOUR_TICKS}md`,
      `${FENCE}text`,
      "内层帧说明",
      `${FENCE}`,
      FOUR_TICKS,
      "",
      "视频提示词：",
      "~~~text",
      "镜头1：第一段视频提示词",
      "~~~",
      "",
      "### 分镜 2",
      "",
      "- **画面与动作**：第二段动作",
      "",
      "视频提示词：",
      `${FENCE}text`,
      "镜头2：第二段视频提示词",
      FENCE,
      ""
    ].join("\n");

    const parsed = parseSingleFileShot("03_分镜与镜头/场-001/镜头组-001/镜头-001.md", md, "shot-001");
    expect(parsed.storyboards).toHaveLength(2);
    expect(parsed.storyboards[0]!.document.keyframes).toHaveLength(1);
    expect(parsed.storyboards[0]!.document.videoPromptSegment).toBe("镜头1：第一段视频提示词");
    expect(parsed.storyboards[1]!.document.videoPromptSegment).toBe("镜头2：第二段视频提示词");
  });
});

describe("D12a-03: missing/mismatched storyboard segments fail assemble", () => {
  test("fails assemble and does not write partial prompt on prefix mismatch", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [
      { number: 1, videoPrompt: "镜头2：前缀写错的第一段。" },
      { number: 2, videoPrompt: "镜头2：正确的第二段。" }
    ]);

    const tree = await buildContentTree(projectRoot);
    const shot = tree.shots[0]!;
    const assembly = assembleShotVideoPrompt(
      shot.document,
      shot.storyboards.map((sb) => sb.document)
    );
    expect(assembly.text).toBeNull();
    expect(assembly.issues.map((i) => i.code)).toContain("content-segment-prefix-mismatch");

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(false);
    expect(assembled.issues.map((i) => i.code)).toContain("content-segment-prefix-mismatch");
    const step5 = await fs.readFile(path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"), "utf8");
    expect(step5).not.toContain("镜头2：正确的第二段。");
    expect(step5).toContain("分镜视频提示词片段还没写齐");
  });

  test("fails assemble and returns null text when one segment video prompt is empty", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [
      { number: 1, videoPrompt: "   " },
      { number: 2, videoPrompt: "镜头2：正确的第二段。" }
    ]);

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(false);
    expect(assembled.issues.map((i) => i.code)).toContain("content-identity-invalid");
    const step5 = await fs.readFile(path.join(projectRoot, "05_视频生成/00_视频发片提示词总单.md"), "utf8");
    expect(step5).not.toContain("镜头2：正确的第二段。");
    expect(step5).toContain("分镜视频提示词片段还没写齐");
  });
});

describe("D12a-04: cross-kind block uniqueness and kind-scoped lookup", () => {
  test("flags same-name manual and auto blocks and preserves colons in error message", () => {
    const mixed = [
      renderManualBlock("镜头总表", "人工内容"),
      "",
      renderAutoBlock("镜头总表", "自动内容")
    ].join("\n");
    const parsedMixed = parseContentBlocks(mixed, "doc.md");
    expect(parsedMixed.issues).toEqual([
      expect.objectContaining({
        code: "content-block-marker-invalid",
        message: expect.stringContaining("镜头总表")
      })
    ]);

    const withColon = [
      renderManualBlock("模块:列表", "甲"),
      "",
      renderManualBlock("模块:列表", "乙")
    ].join("\n");
    const parsedColon = parseContentBlocks(withColon, "doc.md");
    expect(parsedColon.issues).toEqual([
      expect.objectContaining({
        code: "content-block-marker-invalid",
        message: expect.stringContaining("模块:列表")
      })
    ]);

    const manualOnly = renderManualBlock("镜头总表", "必须保留的人工内容");
    expect(findContentBlock(manualOnly, "镜头总表", "auto")).toBeNull();
    expect(getContentBlockBody(manualOnly, "镜头总表", "auto")).toBeNull();
    expect(replaceContentBlockBody(manualOnly, "镜头总表", "新自动内容", "auto")).toBeNull();
  });

  test("assembleContentTree refuses to overwrite a manual block sharing an auto block name", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [{ number: 1, videoPrompt: "镜头1：推门。" }]);
    const manualOverview = [
      "# 镜头总表",
      "",
      renderManualBlock("镜头总表", "人工保护内容"),
      "",
      renderAutoBlock("镜头总表", "旧自动内容"),
      ""
    ].join("\n");
    await writeProjectFile(projectRoot, "03_分镜与镜头/00_镜头总表.md", manualOverview);

    const assembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(assembled.ok).toBe(false);
    expect(assembled.issues.map((i) => i.code)).toContain("content-block-marker-invalid");
    const after = await fs.readFile(path.join(projectRoot, "03_分镜与镜头/00_镜头总表.md"), "utf8");
    expect(after).toBe(manualOverview);
  });
});

describe("D12a-05: replaceContentBlockBody preserves UTF-8 BOM and CRLF", () => {
  test("preserves leading BOM and CRLF on line-0 and headed auto blocks", () => {
    const line0 = "\uFEFF<!-- avw:auto:start name=表 -->\r\nold\r\n<!-- avw:auto:end name=表 -->\r\n";
    const updated0 = replaceContentBlockBody(line0, "表", "行一\n行二", "auto");
    expect(updated0).not.toBeNull();
    expect(updated0!.startsWith("\uFEFF")).toBe(true);
    expect(updated0!.replace(/\r\n/gu, "")).not.toContain("\n");
    expect(updated0).toContain("行一\r\n行二");

    const headed = "\uFEFF# 标题\r\n\r\n<!-- avw:auto:start name=表 -->\r\nold\r\n<!-- avw:auto:end name=表 -->\r\n";
    const updatedHeaded = replaceContentBlockBody(headed, "表", "新内容", "auto");
    expect(updatedHeaded).not.toBeNull();
    expect(updatedHeaded!.startsWith("\uFEFF# 标题\r\n")).toBe(true);
    expect(updatedHeaded!.replace(/\r\n/gu, "")).not.toContain("\n");
  });
});

describe("D12a-06: underscore alias resolution for transition frames and negative constraints", () => {
  test("resolves transition frame links and image filenames across underscore aliases", async () => {
    const projectRoot = await createContentProject();
    await writeProjectFile(projectRoot, "05_视频生成/_衔接帧/镜头001_衔接帧.png", MINIMAL_PNG);
    await writeProjectFile(
      projectRoot,
      "05_视频生成/_衔接帧/00_衔接说明.md",
      "- @镜头002_衔接帧：[镜头001_衔接帧.png](./镜头001_衔接帧.png)\n"
    );
    const index = await loadMaterialIndex(projectRoot);
    expect(index.tokenFilePaths?.get("@镜头001_衔接帧")).toBe("05_视频生成/_衔接帧/镜头001_衔接帧.png");
    expect(index.tokenFilePaths?.get("@镜头001衔接帧")).toBe("05_视频生成/_衔接帧/镜头001_衔接帧.png");
    expect(index.tokenFilePaths?.get("@镜头002衔接帧")).toBe("05_视频生成/_衔接帧/镜头001_衔接帧.png");
  });

  test("resolves candidate-scoped negative constraints when file link is registered via underscore alias", async () => {
    const projectRoot = await createContentProject();
    await writeProjectFile(projectRoot, "02_世界设定/角色/阿岚/阿岚_v002_c01.png", MINIMAL_PNG);
    await writeProjectFile(
      projectRoot,
      "02_世界设定/角色/阿岚/00_阿岚.md",
      [
        "# 阿岚",
        "",
        "- ID：chr-000000000000000000000001",
        "- 三视图引用：@阿岚_三视图（[阿岚_v002_c01.png](./阿岚_v002_c01.png)）",
        "- 禁止项：",
        "  - v002_c01 不要出现多余披风",
        "  - v003_c01 不要出现旧发簪",
        ""
      ].join("\n")
    );
    await seedSingleShot(projectRoot, [
      { number: 1, videoPrompt: "镜头1：阿岚回眸，参考 @阿岚三视图。", refs: "@阿岚三视图" }
    ]);
    const tree = await buildContentTree(projectRoot);
    const index = await loadMaterialIndex(projectRoot);
    expect(index.step2AssetDefects?.get("@阿岚_三视图")?.some((item) => item.includes("多余披风"))).toBe(true);
    expect(index.step2AssetDefects?.get("@阿岚_三视图")?.some((item) => item.includes("旧发簪"))).toBe(false);
    const negatives = collectShotNegativeConstraints(tree.shots[0]!, index);
    expect(negatives.assetDefectItems.some((item) => item.includes("多余披风"))).toBe(true);
    expect(negatives.assetDefectItems.some((item) => item.includes("旧发簪"))).toBe(false);
  });
});

describe("D12a-07: angle-bracketed and percent-encoded Markdown links in shot-graph", () => {
  test("resolves angle-bracketed destinations with spaces and percent-encoded paths", () => {
    const source = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    expect(
      resolveProjectMarkdownLink(source, "<../../../../04_关键帧生成/my sheet.md#shot-001-keyframe-01>")
    ).toBe("04_关键帧生成/my sheet.md");
    expect(
      resolveProjectMarkdownLink(source, "../../../../04_关键帧生成/my%20sheet.md#shot-001-keyframe-01")
    ).toBe("04_关键帧生成/my sheet.md");

    const file: ShotGraphFile = {
      step: 3,
      relPath: source,
      fileName: "00_镜头-001.md",
      content: [
        "[关键帧 1](<../../../../04_关键帧生成/my sheet.md#shot-001-keyframe-01>)",
        '[关键帧 2](../../../../04_关键帧生成/my%20other%20sheet.md "说明")'
      ].join("\n")
    };
    expect(linkedStepFiles(file, 4)).toEqual([
      "04_关键帧生成/my sheet.md",
      "04_关键帧生成/my other sheet.md"
    ]);
  });
});

describe("D12a-08: case-insensitive .MD routing in setting-models-core", () => {
  test("routes uppercase .MD primary and supplemental setting documents properly", () => {
    const primaryPath = "02_世界设定/角色/阿岚/00_阿岚.MD";
    const supplementalPath = "02_世界设定/角色/阿岚/备注.MD";
    const primaryContent = "# 阿岚\n\n- ID：chr-111111111111111111111111\n- 简介：主角。\n";
    const supplementalContent = "# 补充备注\n\n## 背景说明\n\n没有 ID 字段。\n";

    expect(isSupplementalEntityDocumentPath(primaryPath)).toBe(false);
    expect(isSupplementalEntityDocumentPath(supplementalPath)).toBe(true);

    const parsed = parseSettingDocument(primaryContent, primaryPath);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.id).toBe("chr-111111111111111111111111");
    expect(parsed.items[0]?.name).toBe("阿岚");

    const issues = verifySettingIds([
      { relPath: primaryPath, content: primaryContent },
      { relPath: supplementalPath, content: supplementalContent }
    ]);
    expect(issues).toEqual([]);
  });
});

describe("D12a-09: resolveSettingEntityDir rejects empty/invalid IDs", () => {
  test("returns null for empty or invalid IDs even when an entity lacks an ID", async () => {
    const projectRoot = await createContentProject();
    await writeProjectFile(
      projectRoot,
      "02_世界设定/角色/无编号/00_无编号.md",
      "# 无编号\n\n- 简介：故意缺少 ID。\n"
    );

    expect(await resolveSettingEntityDir(projectRoot, "")).toBeNull();
    expect(await resolveSettingEntityDir(projectRoot, "not-a-valid-id")).toBeNull();
  });
});

describe("D12a-10: duplicate sceneId/groupId and single-file shot collisions", () => {
  test("reports colliding sceneIds globally and groupIds per scene while allowing same groupId across scenes", async () => {
    const projectRoot = await createContentProject();
    await writeProjectFile(projectRoot, "03_分镜与镜头/场-001_早市/00_场总览.md", "# 场-001：早市\n");
    await writeProjectFile(projectRoot, "03_分镜与镜头/场-001_晚市/00_场总览.md", "# 场-001：晚市\n");
    await writeProjectFile(projectRoot, "03_分镜与镜头/场-001_早市/镜头组-001_甲/00_镜头组总览.md", "# 镜头组-001：甲\n");
    await writeProjectFile(projectRoot, "03_分镜与镜头/场-001_早市/镜头组-001_乙/00_镜头组总览.md", "# 镜头组-001：乙\n");
    await writeProjectFile(projectRoot, "03_分镜与镜头/场-002_山道/00_场总览.md", "# 场-002：山道\n");
    await writeProjectFile(projectRoot, "03_分镜与镜头/场-002_山道/镜头组-001_开场/00_镜头组总览.md", "# 镜头组-001：开场\n");

    const tree = await buildContentTree(projectRoot);
    const identityIssues = tree.issues.filter((issue) => issue.code === "content-identity-invalid");
    expect(identityIssues.some((issue) => issue.message.includes("scene-001"))).toBe(true);
    expect(identityIssues.some((issue) => issue.message.includes("group-001") && issue.message.includes("scene-001"))).toBe(true);
    expect(identityIssues.some((issue) => issue.path?.includes("场-002_山道"))).toBe(false);
  });

  test("emits duplicate-shot-id when single-file shot collides with shot directory", async () => {
    const projectRoot = await createContentProject({ singleFileShot: true });
    await seedSingleShot(projectRoot, [{ number: 1, videoPrompt: "镜头1：目录镜头。" }]);
    await writeProjectFile(
      projectRoot,
      "03_分镜与镜头/场-001_早市/镜头组-001_开摊/镜头-001.md",
      [
        "# 镜头-001：同名文件镜头",
        "",
        "### 分镜 1",
        "",
        `${FENCE}text`,
        "镜头1：单文件镜头。",
        FENCE,
        ""
      ].join("\n")
    );

    const tree = await buildContentTree(projectRoot);
    expect(tree.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate-shot-id",
          path: "03_分镜与镜头/场-001_早市/镜头组-001_开摊/镜头-001.md"
        })
      ])
    );

    // CF1 #1: full-project assemble forwards duplicate-shot-id and fails ok
    const fullAssembled = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(fullAssembled.ok).toBe(false);
    expect(fullAssembled.issues.map((issue) => issue.code)).toContain("duplicate-shot-id");
  });

  test("CF1 #1: assembleContentTree respects onlyRelPaths when forwarding tree issues and stays strict on full assemble", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [
      { number: 1, videoPrompt: "镜头1：正常第一段。" },
      { number: 2, videoPrompt: "镜头2：正常第二段。" }
    ]);
    // Add an unrelated incomplete draft shot missing 「视频提示词」 section
    const draftDir = path.join(projectRoot, "03_分镜与镜头/场-001_早市/镜头组-001_开摊/镜头-002_草稿");
    await fs.outputFile(
      path.join(draftDir, "00_镜头-002_草稿.md"),
      "# 镜头 002：草稿\n\n- 观看顺序：2\n- 目标时长：5秒\n",
      "utf8"
    );
    await fs.outputFile(
      path.join(draftDir, "分镜-01.md"),
      "# 分镜-01：草稿\n\n## 一、本段正文（画面与动作）\n\n尚未写视频提示词。\n",
      "utf8"
    );

    const targeted = await assembleContentTree(projectRoot, {
      force: true,
      skipBackup: true,
      onlyRelPaths: new Set(["05_视频生成/00_视频发片提示词总单.md"])
    });
    expect(targeted.ok).toBe(true);
    expect(targeted.issues.some((issue) => issue.path?.includes("镜头-002"))).toBe(false);

    const full = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(full.ok).toBe(false);
    expect(full.issues.some((issue) => issue.code === "content-identity-invalid" && issue.path?.includes("镜头-002"))).toBe(true);
  });

  test("CF1 #1: full-project assemble forwards duplicate scene/group identity issues", async () => {
    const projectRoot = await createContentProject();
    await seedSingleShot(projectRoot, [{ number: 1, videoPrompt: "镜头1：正常段。" }]);
    await fs.outputFile(
      path.join(projectRoot, "03_分镜与镜头/场-001_重复/00_场总览.md"),
      "# 场 001：重复\n",
      "utf8"
    );
    const full = await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    expect(full.ok).toBe(false);
    expect(
      full.issues.some((issue) => issue.code === "content-identity-invalid" && issue.message.includes("对应了多个场目录"))
    ).toBe(true);
  });

  test("CF1 #8: parseSingleFileShot keeps second keyframe block starting with 镜头1： inside keyframe", () => {
    const md = [
      "# 镜头-001：双代码块关键帧",
      "",
      "### 分镜 1",
      "",
      "- **画面与动作**：开场动作",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      "",
      "中文完整版本：",
      `${FENCE}text`,
      "画面中文描述。",
      FENCE,
      "",
      "可复制提示词：",
      `${FENCE}text`,
      "镜头1：这是关键帧的第二段图片提示词。",
      FENCE,
      "",
      "视频提示词：",
      `${FENCE}text`,
      "镜头1：这才是真正的视频提示词。",
      FENCE,
      ""
    ].join("\n");

    const parsed = parseSingleFileShot("03_分镜与镜头/场-001/镜头组-001/镜头-001.md", md, "shot-001");
    expect(parsed.storyboards[0]!.document.keyframes[0]!.prompt).toBe("画面中文描述。");
    expect(parsed.storyboards[0]!.document.keyframes[0]!.copyablePrompt).toBe("镜头1：这是关键帧的第二段图片提示词。");
    expect(parsed.storyboards[0]!.document.videoPromptSegment).toBe("镜头1：这才是真正的视频提示词。");

    const unlabeledMd = [
      "# 镜头-002：无标签双代码块关键帧",
      "",
      "### 分镜 1",
      "",
      "#### 关键帧 01",
      "",
      "- 对应分镜：分镜 1",
      `${FENCE}text`,
      "中文版本。",
      FENCE,
      `${FENCE}text`,
      "镜头1：无标签的第二段图片提示词。",
      FENCE,
      "",
      "#### 视频提示词片段",
      `${FENCE}text`,
      "镜头1：真正的视频提示词片段。",
      FENCE,
      ""
    ].join("\n");

    const parsedUnlabeled = parseSingleFileShot("03_分镜与镜头/场-001/镜头组-001/镜头-002.md", unlabeledMd, "shot-002");
    expect(parsedUnlabeled.storyboards[0]!.document.keyframes[0]!.copyablePrompt).toBe("镜头1：无标签的第二段图片提示词。");
    expect(parsedUnlabeled.storyboards[0]!.document.videoPromptSegment).toBe("镜头1：真正的视频提示词片段。");
  });
});

describe("D12a-11: roughcut draft preflight failures emit JSON under --json", () => {
  test("returns exit code 1, empty stderr, and structured JSON envelope on missing index or drafts root", async () => {
    const projectRoot = await createTempDir("cranefilm-roughcut-json-");
    const emptyJianyingDir = await createTempDir("cranefilm-empty-jy-");
    const childEnv: NodeJS.ProcessEnv = { ...process.env, LOCALAPPDATA: "" };
    delete childEnv.AVW_JIANYING_DIR;

    const missingIndexRes = await runCli(
      ["--json", "roughcut", "draft", "--project", projectRoot, "--jianying-dir", emptyJianyingDir],
      childEnv
    );
    expect(missingIndexRes.code).toBe(1);
    expect(missingIndexRes.stderr).toBe("");
    expect(JSON.parse(missingIndexRes.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "jianying-draft-error"
      }
    });

    const missingDraftsRootRes = await runCli(
      [
        "--json",
        "roughcut",
        "draft",
        "--project",
        projectRoot,
        "--jianying-dir",
        emptyJianyingDir,
        "--index-file",
        path.join(emptyJianyingDir, "missing-root_meta_info.json")
      ],
      childEnv
    );
    expect(missingDraftsRootRes.code).toBe(1);
    expect(missingDraftsRootRes.stderr).toBe("");
    expect(JSON.parse(missingDraftsRootRes.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "jianying-draft-error"
      }
    });
  });
});
