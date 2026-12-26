import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  assembleContentTree,
  autoBlockDrifted,
  checkContentConsistency,
  inspectAutoBlockDrift,
  renderStep4PromptSheet,
  renderStep5PromptSheet
} from "../src/lib/content-assemble.js";
import { buildContentTree, renderAutoBlock, renderManualBlock } from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import {
  chooseBacktickFence,
  extractCopyablePromptFromMarkdown,
  extractFirstFencedBlock,
  renderFencedCodeBlock
} from "../src/lib/markdown-fence.js";
import { lintProjectPrompts } from "../src/lib/prompt-linter.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import { verifyProject } from "../src/lib/verify.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function makeTempDir(prefix = "avw-p1-s24b-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function seedMinimalContentTreeProject(options?: {
  shotDuration?: number;
  videoPromptLines?: string[];
  storyboardBody?: string;
  keyframesBlock?: string;
  extraStoryboards?: Array<{
    number: number;
    body?: string;
    keyframesBlock?: string;
    videoPromptLines?: string[];
  }>;
  scriptContent?: string;
}): Promise<{ root: string; projectRoot: string; shotRelPath: string; storyboardRelPath: string }> {
  const root = await makeTempDir("avw-p1-s24b-proj-");
  const projectRoot = await createProject({
    targetRoot: root,
    projectName: "p1-s24b-test",
    ide: "codex",
    pack: "official-ai-video",
    imagePlatform: "openai",
    videoPlatform: "seedance",
    startFrom: "script"
  });

  if (options?.scriptContent !== undefined) {
    await fs.writeFile(path.join(projectRoot, "01_概念策划", "剧本.md"), options.scriptContent, "utf8");
  }

  const sceneDir = path.join(projectRoot, "03_分镜与镜头", "场-001_雨夜");
  const groupDir = path.join(sceneDir, "镜头组-001_进门");
  const shotDir = path.join(groupDir, "镜头-001_开场");
  await fs.ensureDir(shotDir);

  await fs.writeFile(
    path.join(sceneDir, "00_场总览.md"),
    ["# 场-001：雨夜", "", renderAutoBlock("场镜头组表", ""), "", renderManualBlock("人工摘要", "雨夜场。"), ""].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(groupDir, "00_镜头组总览.md"),
    ["# 镜头组-001：进门", "", renderAutoBlock("组镜头表", ""), "", renderManualBlock("人工摘要", "进门组。"), ""].join("\n"),
    "utf8"
  );

  const shotDuration = options?.shotDuration ?? 6;
  await fs.writeFile(
    path.join(shotDir, "00_镜头-001.md"),
    [
      "# 镜头-001：开场",
      "",
      "- 观看顺序：1",
      `- 目标时长：${String(shotDuration)} 秒`,
      "",
      "## 一、分镜速览",
      "",
      renderAutoBlock("分镜速览", ""),
      "",
      "## 二、图片提示词",
      "",
      renderAutoBlock("图片提示词", ""),
      "",
      "## 三、完整视频提示词",
      "",
      renderManualBlock("视频提示词前段", "电影写实光影。"),
      "",
      renderAutoBlock("镜头段拼装", ""),
      "",
      renderManualBlock("视频提示词后段", "无配乐、无字幕。"),
      "",
      renderAutoBlock("完整视频提示词预览", ""),
      ""
    ].join("\n"),
    "utf8"
  );

  const primaryPrompt = options?.videoPromptLines ?? ["镜头1：中景，林青靠左站立，缓慢推镜。"];
  const primaryBody =
    options?.storyboardBody ?? "- 景别：中景\n- 人物与位置：林青靠左站立。\n- 画面与动作：林青推开旧木门。\n- 分镜时长：6 秒";
  const primaryKeyframes = options?.keyframesBlock ?? "本段没有单独关键帧。";

  await fs.writeFile(
    path.join(shotDir, "分镜-01.md"),
    [
      "# 分镜-01：推门",
      "",
      "## 一、本段正文",
      "",
      primaryBody,
      "",
      "## 二、本段关键帧",
      "",
      primaryKeyframes,
      "",
      "## 三、视频提示词",
      "",
      renderFencedCodeBlock(primaryPrompt.join("\n")),
      ""
    ].join("\n"),
    "utf8"
  );

  for (const extra of options?.extraStoryboards ?? []) {
    const numStr = String(extra.number).padStart(2, "0");
    await fs.writeFile(
      path.join(shotDir, `分镜-${numStr}.md`),
      [
        `# 分镜-${numStr}：续镜`,
        "",
        "## 一、本段正文",
        "",
        extra.body ?? `- 景别：近景\n- 画面与动作：人物停步。\n- 分镜时长：4 秒`,
        "",
        "## 二、本段关键帧",
        "",
        extra.keyframesBlock ?? "本段没有单独关键帧。",
        "",
        "## 三、视频提示词",
        "",
        renderFencedCodeBlock((extra.videoPromptLines ?? [`镜头${String(extra.number)}：近景，人物停步。`]).join("\n")),
        ""
      ].join("\n"),
      "utf8"
    );
  }

  return {
    root,
    projectRoot,
    shotRelPath: "03_分镜与镜头/场-001_雨夜/镜头组-001_进门/镜头-001_开场/00_镜头-001.md",
    storyboardRelPath: "03_分镜与镜头/场-001_雨夜/镜头组-001_进门/镜头-001_开场/分镜-01.md"
  };
}

describe("Stage 2 Batch S2-4b: U-032 content-assemble symlink, missing-hash & CRLF hardening", () => {
  test("U-032: missing tamper hash on manually edited auto-block blocks overwrite without --force and activates verify missing-hash diagnostic", async () => {
    const { projectRoot, shotRelPath } = await seedMinimalContentTreeProject();
    const initial = await assembleContentTree(projectRoot, { force: true });
    expect(initial.ok).toBe(true);

    // Strip the tamper-detection hash comment and manually edit the auto-block body
    const shotAbs = path.join(projectRoot, shotRelPath);
    const original = await fs.readFile(shotAbs, "utf8");
    const manualBody = "镜头1：导演手改后顺手删掉哈希注释的正文。";
    const stripped = original.replace(
      /<!-- avw:auto:start name=镜头段拼装 -->[\s\S]*?<!-- avw:auto:end name=镜头段拼装 -->/u,
      `<!-- avw:auto:start name=镜头段拼装 -->\n${manualBody}\n<!-- avw:auto:end name=镜头段拼装 -->`
    );
    expect(stripped).not.toBe(original);
    await fs.writeFile(shotAbs, stripped, "utf8");

    expect(inspectAutoBlockDrift(manualBody)).toBe("missing-hash");
    expect(autoBlockDrifted(manualBody)).toBe(true);
    // Empty and template placeholders remain non-drifted for first-time assembly
    expect(autoBlockDrifted("")).toBe(false);
    expect(autoBlockDrifted("（待拼装）")).toBe(false);
    expect(autoBlockDrifted("（待刷新）")).toBe(false);

    // Non-force assemble must preserve user text and report content-summary-manual-drift
    const nonForce = await assembleContentTree(projectRoot, { force: false });
    expect(
      nonForce.issues.some((issue) => issue.code === "content-summary-manual-drift" && issue.message.includes("缺少防篡改哈希"))
    ).toBe(true);
    expect(await fs.readFile(shotAbs, "utf8")).toContain(manualBody);

    // verifyProject must surface the missing-hash manual-drift diagnostic
    const verified = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(
      verified.issues.some((issue) => issue.code === "content-summary-manual-drift" && issue.message.includes("缺少防篡改哈希"))
    ).toBe(true);

    // Explicit --force recovers and restores tamper hash
    const forced = await assembleContentTree(projectRoot, { force: true });
    expect(forced.ok).toBe(true);
    const afterForce = await fs.readFile(shotAbs, "utf8");
    expect(afterForce).not.toContain(manualBody);
    expect(afterForce).toContain("<!-- avw:auto:hash=");
  });

  test("U-032: rejects interior symlinks on target dirs and .tmp/content-backup without modifying external files", async () => {
    const { root, projectRoot } = await seedMinimalContentTreeProject();
    const initial = await assembleContentTree(projectRoot, { force: true });
    expect(initial.ok).toBe(true);

    // 1. Replace 04_关键帧生成 with a symlink/junction pointing outside the project
    const outsideStep4 = path.join(root, "outside-step4");
    await fs.ensureDir(outsideStep4);
    const externalSentinel = path.join(outsideStep4, "00_图片发片提示词总单.md");
    await fs.writeFile(externalSentinel, "EXTERNAL_SENTINEL_UNTOUCHED", "utf8");

    const step4Dir = path.join(projectRoot, "04_关键帧生成");
    await fs.remove(step4Dir);
    await fs.symlink(outsideStep4, step4Dir, process.platform === "win32" ? "junction" : "dir");

    await expect(assembleContentTree(projectRoot, { force: true })).rejects.toThrow(/符号链接/u);
    expect(await fs.readFile(externalSentinel, "utf8")).toBe("EXTERNAL_SENTINEL_UNTOUCHED");

    // Restore regular 04_关键帧生成 directory
    await fs.remove(step4Dir);
    await fs.ensureDir(step4Dir);

    // 2. Replace .tmp/content-backup with a symlink/junction pointing outside the project
    const outsideBackup = path.join(root, "outside-backup");
    await fs.ensureDir(outsideBackup);
    const backupDir = path.join(projectRoot, ".tmp", "content-backup");
    await fs.remove(backupDir);
    await fs.ensureDir(path.dirname(backupDir));
    await fs.symlink(outsideBackup, backupDir, process.platform === "win32" ? "junction" : "dir");

    await expect(assembleContentTree(projectRoot, { force: true })).rejects.toThrow(/符号链接/u);
    expect(await fs.readdir(outsideBackup)).toEqual([]);
  });

  test("U-032: appending missing auto-block onto a CRLF file preserves CRLF with zero mixed \\r\\n\\n endings", async () => {
    const { projectRoot, shotRelPath } = await seedMinimalContentTreeProject();
    const shotAbs = path.join(projectRoot, shotRelPath);
    const crlfContent = [
      "# 镜头-001：开场",
      "",
      "- 观看顺序：1",
      "- 目标时长：6 秒",
      "",
      renderAutoBlock("分镜速览", ""),
      "",
      renderAutoBlock("图片提示词", ""),
      "",
      renderAutoBlock("镜头段拼装", ""),
      ""
    ]
      .join("\n")
      .replace(/\n/gu, "\r\n");
    await fs.writeFile(shotAbs, crlfContent, "utf8");

    const res = await assembleContentTree(projectRoot, { force: true });
    expect(res.ok).toBe(true);
    const updated = await fs.readFile(shotAbs, "utf8");
    expect(updated).toContain("<!-- avw:auto:start name=完整视频提示词预览 -->");
    expect(updated).not.toMatch(/\r\n\n/u);
    expect(updated).not.toMatch(/[^\r]\n/u);
  });
});

describe("Stage 2 Batch S2-4b: U-033 dynamic code fences & fence-aware extractCopyablePrompt", () => {
  test("U-033: video prompt containing ### headings and literal triple backticks round-trips through assemble + check + verify cleanly", async () => {
    const promptWithHeadingsAndTicks = [
      "镜头1：中景，林青推开旧木门。",
      "### 声音要求",
      "雨滴敲窗与木门吱呀声。",
      "```",
      "<!-- avw:dispatch:end -->",
      "```",
      "## 补充画面",
      "冷色路灯光斑映在门槛上。"
    ];

    expect(chooseBacktickFence(promptWithHeadingsAndTicks.join("\n"))).toBe("````");

    const { projectRoot } = await seedMinimalContentTreeProject({
      videoPromptLines: promptWithHeadingsAndTicks
    });

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.ok).toBe(true);

    const step5Sheet = await fs.readFile(
      path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"),
      "utf8"
    );
    // Must wrap with 4-backtick fence so embedded ``` and <!-- avw:dispatch:end --> stay inside the fence
    expect(step5Sheet).toContain("````text");
    expect(step5Sheet).toContain("### 声音要求");
    expect(step5Sheet).toContain("## 补充画面");

    const extracted = extractCopyablePromptFromMarkdown(step5Sheet);
    expect(extracted).not.toBeNull();
    expect(extracted).toContain("### 声音要求");
    expect(extracted).toContain("<!-- avw:dispatch:end -->");
    expect(extracted).toContain("## 补充画面");

    // content check must NOT false-alarm on missing/mismatched copyable prompt
    const check = await checkContentConsistency(projectRoot);
    expect(check.issues.filter((issue) => issue.code === "content-summary-execution-mismatch")).toEqual([]);
    expect(check.issues).toEqual([]);

    // Step 4 keyframe prompt with embedded triple backticks also uses 4-backtick fence
    const tree = await buildContentTree(projectRoot);
    const { config } = await readProjectConfig(projectRoot);
    const renderedStep5 = renderStep5PromptSheet(tree, config, {
      records: new Map(),
      canonicalRecords: new Map(),
      identityConflicts: [],
      previewPaths: new Map()
    });
    expect(renderedStep5).toContain("````text");
    expect(extractFirstFencedBlock("````text\na\n```\nb\n````")).toBe("a\n```\nb");
  });
});

describe("Stage 2 Batch S2-4b: U-036 prompt-linter placeholder tightening & manualPrompt override coverage", () => {
  test("U-036: natural words like 按需, 画面锚点, and 尚未写完 no longer bypass hard prompt-lint gates", async () => {
    const { projectRoot } = await seedMinimalContentTreeProject({
      keyframesBlock: [
        "#### 关键帧 01",
        "- 对应分镜：分镜 1",
        "- 关键时刻：推门瞬间",
        "",
        "```text",
        "中景构图画面锚点偏左，镜头按需缓推，林青朝北窗望去。",
        "```"
      ].join("\n"),
      videoPromptLines: ["镜头1：桌上信纸尚未写完，林青抬头朝北窗望去，没有任何汽车。"]
    });

    const configRes = await readProjectConfig(projectRoot);
    const strictConfig = {
      ...configRes.config!,
      lint: {
        enabled: true,
        rules: {
          "prompt-compass-word": "error" as const,
          "prompt-negative-in-positive": "error" as const
        }
      }
    };

    const lintResult = await lintProjectPrompts({ projectRoot, config: strictConfig });
    const step4Compass = lintResult.issues.filter(
      (issue) => issue.code === "prompt-compass-word" && issue.path?.includes("分镜-01.md")
    );
    const step5Compass = lintResult.issues.filter(
      (issue) => issue.code === "prompt-compass-word" && issue.path?.includes("00_镜头-001.md")
    );
    const step5Neg = lintResult.issues.filter(
      (issue) => issue.code === "prompt-negative-in-positive" && issue.path?.includes("00_镜头-001.md")
    );
    expect(step4Compass.length).toBeGreaterThan(0);
    expect(step5Compass.length).toBeGreaterThan(0);
    expect(step5Neg.length).toBeGreaterThan(0);
  });

  test("U-036: active desktop manualPrompt override is checked for prompt-body-drift and deleted dialogue", async () => {
    const { projectRoot } = await seedMinimalContentTreeProject({
      scriptContent: "# 剧本\n\n> 林青：「今晚别把灯关掉。」\n",
      storyboardBody: "- 景别：中景\n- 人物与位置：林青靠左站立。\n- 画面与动作：林青说“今晚别把灯关掉。”\n- 分镜时长：6 秒",
      videoPromptLines: ["镜头1：中景，林青靠左站立，说道：“今晚别把灯关掉。”"]
    });

    // Simulate desktop manualPrompt override that flips 靠左 -> 靠右 AND drops the dialogue line
    await fs.outputJson(path.join(projectRoot, ".cranefilm", "shot-overrides.json"), {
      version: 1,
      shots: {
        "shot-001": {
          video: {
            syncMode: "manual",
            manualPrompt: "镜头1：中景，林青靠右站立，沉默望向门口，无配乐、无字幕。"
          }
        }
      }
    });

    const configRes = await readProjectConfig(projectRoot);
    const strictConfig = {
      ...configRes.config!,
      lint: {
        enabled: true,
        rules: {
          "prompt-body-drift": "error" as const,
          "dialogue-coverage-check": "error" as const
        }
      }
    };

    const lintResult = await lintProjectPrompts({ projectRoot, config: strictConfig });
    expect(lintResult.issues.some((issue) => issue.code === "prompt-body-drift")).toBe(true);
    expect(lintResult.issues.some((issue) => issue.code === "dialogue-coverage-check")).toBe(true);
  });
});

describe("Stage 2 Batch S2-4b: U-040 content assemble returns ok: false on keyframe conflict & shot-duration-exceeded", () => {
  test("U-040: duplicate keyframe 01 across two storyboards in the same shot yields ok: false", async () => {
    const kf01 = [
      "#### 关键帧 01",
      "- 对应分镜：分镜 1",
      "- 关键时刻：推门",
      "",
      "```text",
      "林青推开木门。",
      "```"
    ].join("\n");
    const { projectRoot } = await seedMinimalContentTreeProject({
      keyframesBlock: kf01,
      extraStoryboards: [
        {
          number: 2,
          keyframesBlock: kf01.replace("对应分镜：分镜 1", "对应分镜：分镜 2")
        }
      ]
    });

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.ok).toBe(false);
    expect(
      assembled.issues.some(
        (issue) => issue.code === "invalid-keyframe-mapping" && issue.message.includes("重复使用")
      )
    ).toBe(true);
    expect(
      assembled.issues.some(
        (issue) => issue.code === "content-identity-invalid" && issue.message.includes("关键帧声明争用")
      )
    ).toBe(true);

    // Step 4 sheet helper still omits conflicting keyframe without crashing
    const tree = await buildContentTree(projectRoot);
    const { config } = await readProjectConfig(projectRoot);
    const sheet4 = renderStep4PromptSheet(tree, config, {
      records: new Map(),
      canonicalRecords: new Map(),
      identityConflicts: [],
      previewPaths: new Map()
    });
    expect(sheet4).not.toContain("keyframe=keyframe-01");
  });

  test("U-040: shot duration exceeding configured max_shot_seconds yields ok: false", async () => {
    const { projectRoot } = await seedMinimalContentTreeProject({
      shotDuration: 45,
      storyboardBody: "- 景别：远景\n- 画面与动作：长镜头缓行。\n- 分镜时长：45 秒"
    });

    const assembled = await assembleContentTree(projectRoot, { force: true });
    expect(assembled.ok).toBe(false);
    expect(assembled.issues.some((issue) => issue.code === "shot-duration-exceeded")).toBe(true);
  });
});
