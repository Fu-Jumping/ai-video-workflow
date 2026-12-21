import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { assembleContentTree } from "../src/lib/content-assemble.js";
import * as contentTreeModule from "../src/lib/content-tree.js";
import { createProject } from "../src/lib/init.js";
import { buildMcpContext, buildMcpLibtvContext } from "../src/lib/mcp/context.js";
import { writeState } from "../src/lib/libtv/project-binding.js";
import { syncProject } from "../src/lib/sync.js";

const tempRoots: string[] = [];
const repoRoot = path.resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

async function createChineseMcpProject({ research = false }: { research?: boolean } = {}): Promise<string> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-mcp-cn-"));
  tempRoots.push(projectRoot);
  await fs.writeFile(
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
      ...(research ? ["  research_step:", "    enabled: true"] : []),
      "  enhanced_flow:",
      "    enabled: true",
      "content:",
      "  format_version: 1"
    ].join("\n"),
    "utf8"
  );

  for (const dir of [
    ...(research ? ["00_前期研究"] : []),
    "01_概念策划",
    "02_世界设定",
    "03_分镜与镜头",
    "04_关键帧生成",
    "05_视频生成",
    "06_执行计划"
  ]) {
    await fs.ensureDir(path.join(projectRoot, dir));
  }
  await fs.ensureDir(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001"));
  await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"), "# 场-001 场总览\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"), "# 镜头组-001 镜头组总览\n", "utf8");

  for (const shotNumber of ["001", "002", "003"]) {
    const shotDir = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", `镜头-${shotNumber}`);
    await fs.ensureDir(shotDir);
    await fs.writeFile(
      path.join(shotDir, `00_镜头-${shotNumber}.md`),
      [
        `# 镜头 ${shotNumber}`,
        "",
        `- 观看顺序：${Number.parseInt(shotNumber, 10)}`,
        "- 目标时长：15 秒"
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(
      path.join(shotDir, "分镜-01.md"),
      [
        `# 分镜-01：镜头 ${shotNumber} 第 1 段`,
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：中景。",
        "",
        "## 二、本段关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：起势"
      ].join("\n"),
      "utf8"
    );
  }
  await fs.writeFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "# 图片发片提示词总单\n", "utf8");
  await fs.writeFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "# 视频发片提示词总单\n", "utf8");

  return projectRoot;
}

/** 内容树项目夹具：声明 content.format_version=1，正文放在 03_分镜与镜头/ 下。 */
async function createContentTreeMcpProject(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-mcp-content-"));
  tempRoots.push(root);
  await createProject({
    targetRoot: root,
    projectName: "content-mcp",
    pack: "official-ai-video",
    ide: "codex",
    imagePlatform: "openai",
    videoPlatform: "seedance"
  });
  const projectRoot = path.join(root, "content-mcp");
  await syncProject({ repoRoot, projectRoot, ide: "codex", pack: "official-ai-video" });

  const shotDirectory = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
  await fs.ensureDir(shotDirectory);
  await fs.writeFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001", "00_场总览.md"),
    "# 场-001 场总览\n\n## 这一场讲什么\n\n雾塔门前的清晨。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "00_镜头组总览.md"),
    "# 镜头组-001 镜头组总览\n\n## 这一组讲什么\n\n开场。\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDirectory, "00_镜头-001.md"),
    "# 镜头 001：雾塔门前\n\n- 观看顺序：1\n- 目标时长：15 秒\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(shotDirectory, "分镜-01.md"),
    "# 分镜-01：停步抬头\n\n## 一、本段正文（画面与动作）\n\n- **景别与视角**：中景正面。\n\n阿岚在雾塔门前停步。\n",
    "utf8"
  );
  return projectRoot;
}

describe("MCP read-only context", () => {
  test("builds a deterministic project summary without absolute paths", async () => {
    const projectRoot = await createChineseMcpProject();
    const context = await buildMcpContext({
      projectRoot,
      pack: "official-ai-video"
    });

    expect(context.project.pack).toBe("official-ai-video");
    expect(context.project.projectRoot).toBe(".");
    expect(context.steps.map((step) => step.step)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(context.steps.map((step) => step.directory)).toEqual([
      "01_概念策划",
      "02_世界设定",
      "03_分镜与镜头",
      "04_关键帧生成",
      "05_视频生成",
      "06_执行计划",
      "07_发布物料"
    ]);
    expect(context.verificationCommands).toEqual(
      expect.arrayContaining([
        "ai-video-workflow verify --project <path> --ide codex",
        "ai-video-workflow export-obsidian --project <path> --in-project-view",
        "ai-video-workflow verify-obsidian --project <path> --in-project-view",
        "ai-video-workflow mcp-context --project <path>"
      ])
    );
    expect(context.viewLayers.obsidian).toEqual({
      defaultVaultPath: "_views/obsidian",
      sourceOfTruth: false,
      refreshCommand: "ai-video-workflow export-obsidian --project <path> --in-project-view"
    });
    expect(context.editBoundaries.generated).toContain("_views/obsidian");
    expect(context.editBoundaries.story).toContain("步骤三分镜脚本");
    expect(JSON.stringify(context)).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//);
  });

  test("内容树模式在步骤清单里补上内容目录并标出正文模式", async () => {
    const projectRoot = await createContentTreeMcpProject();
    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });

    expect(context.contentMode).toBe("content-tree");
    expect(context.contentRoot).toBe("03_分镜与镜头");
    const contentStep = context.steps.find((step) => step.directory === "03_分镜与镜头");
    expect(contentStep).toBeDefined();
    expect(contentStep?.step).toBe(3);
    // 新建项目默认带步骤零（研究模式），D64 下步骤三已统一为 03_分镜与镜头。
    expect(context.steps.map((step) => step.step)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(context.steps.filter((step) => step.step === 3).map((step) => step.directory)).toEqual(["03_分镜与镜头"]);

    // 镜头的正文路径来自内容树，分镜身份也要能带出来。
    expect(context.shots.map((shot) => shot.id)).toContain("shot-001");
    const shot = context.shots.find((candidate) => candidate.id === "shot-001");
    expect(shot?.sourcePaths.storyboard).toBe("03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md");
    expect(shot?.storyboards?.map((storyboard) => storyboard.id)).toEqual(["storyboard-01"]);
    expect(JSON.stringify(context)).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//);
  });


  test("内容树模式下分镜身份带出序号、路径与关键帧", async () => {
    const projectRoot = await createContentTreeMcpProject();
    const shotDirectory = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001");
    await fs.writeFile(
      path.join(shotDirectory, "分镜-02.md"),
      [
        "# 分镜-02：转身离开",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：全景。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 2",
        "- 关键时刻：转身的一瞬",
        "",
        "\u0060\u0060\u0060text",
        "阿岚转身离开雾塔。",
        "\u0060\u0060\u0060",
        "",
        "## 三、视频提示词片段",
        "",
        "\u0060\u0060\u0060text",
        "镜头2：全景，阿岚转身离开雾塔。",
        "\u0060\u0060\u0060",
        ""
      ].join(String.fromCharCode(10)),
      "utf8"
    );

    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const shot = context.shots.find((candidate) => candidate.id === "shot-001");
    expect(shot?.storyboards?.map((storyboard) => storyboard.id)).toEqual(["storyboard-01", "storyboard-02"]);
    expect(shot?.storyboards?.map((storyboard) => storyboard.number)).toEqual([1, 2]);
    expect(shot?.storyboards?.map((storyboard) => storyboard.sourcePath)).toEqual([
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
      "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md"
    ]);
    // 展示名可以改，身份不变：标题取 H1 冒号后的文字。
    expect(shot?.storyboards?.[0]?.title).toBe("停步抬头");
    expect(shot?.storyboards?.[0]?.keyframes).toEqual([]);
    expect(shot?.storyboards?.[1]?.keyframes).toEqual(["keyframe-01"]);
    expect(JSON.stringify(context)).not.toMatch(/[A-Z]:\\|[A-Z]:\/|file:\/\/|vscode:\/\//);
  });

  test("显式声明不支持的 formatVersion 时在构建上下文时只读拦截报错", async () => {
    const projectRoot = await createChineseMcpProject();
    await fs.writeFile(
      path.join(projectRoot, "project.config.yaml"),
      [
        "formatVersion: 2",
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
    await expect(buildMcpContext({ projectRoot, pack: "official-ai-video" })).rejects.toThrow("formatVersion");
  });

  test("includes Step 0 in research-mode project context", async () => {
    const projectRoot = await createChineseMcpProject({ research: true });
    const context = await buildMcpContext({
      projectRoot,
      pack: "official-ai-video"
    });

    expect(context.steps.map((step) => step.step)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(context.steps[0]).toEqual({ step: 0, label: "前期研究", directory: "00_前期研究" });
    expect(context.editBoundaries.research).toContain("步骤零前期研究");
  });

  test("maps each shot to Step 3, Step 4, Step 5, and Step 6 source files", async () => {
    const projectRoot = await createChineseMcpProject();
    const context = await buildMcpContext({
      projectRoot,
      pack: "official-ai-video"
    });

    expect(context.shots.map((shot) => shot.id)).toEqual(["shot-001", "shot-002", "shot-003"]);
    for (const shot of context.shots) {
      const number = shot.id.replace("shot-", "");
      expect(shot.groupId).toBe("group-001");
      expect(shot.sourcePaths.storyboard).toBe(`03_分镜与镜头/场-001/镜头组-001/镜头-${number}/00_镜头-${number}.md`);
      expect(shot.sourcePaths.imagePrompt).toBe("04_关键帧生成/00_图片发片提示词总单.md");
      expect(shot.sourcePaths.imagePrompts).toEqual(["04_关键帧生成/00_图片发片提示词总单.md"]);
      expect(shot.sourcePaths.videoPrompt).toBe("05_视频生成/00_视频发片提示词总单.md");
      expect(shot.sourcePaths.executionPlan).toEqual([
        "06_执行计划/00_执行计划.md",
        "06_执行计划/01_图片执行计划.md",
        "06_执行计划/02_视频执行计划.md"
      ]);
      expect(JSON.stringify(shot.sourcePaths)).not.toContain("_views");
    }
  });

  test("requires project config before building context", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-mcp-missing-config-"));
    tempRoots.push(projectRoot);
    await fs.ensureDir(path.join(projectRoot, "03_分镜脚本"));

    await expect(
      buildMcpContext({
        projectRoot,
        pack: "official-ai-video"
      })
    ).rejects.toThrow("Missing project.config.yaml");
  });

  test("requires a directory project root before building context", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-mcp-file-root-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "project.md");
    await fs.writeFile(projectRoot, "# Not a project\n", "utf8");

    await expect(
      buildMcpContext({
        projectRoot,
        pack: "official-ai-video"
      })
    ).rejects.toThrow("must be a directory");
  });

  test("includes LibTV execution status when no state file exists", async () => {
    const projectRoot = await createChineseMcpProject();
    const context = await buildMcpContext({
      projectRoot,
      pack: "official-ai-video"
    });
    expect(context.libtv.available).toBe(false);
    expect(context.libtv.anchors).toEqual([]);
    expect(context.libtv.keyframes).toEqual([]);
  });

  test("requires all Step directories before building context", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-video-workflow-mcp-missing-step-"));
    tempRoots.push(projectRoot);
    await fs.writeFile(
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
        "    default: runway",
        "workflow:",
        "  enhanced_flow:",
        "    enabled: true",
        "content:",
        "  format_version: 1"
      ].join("\n"),
      "utf8"
    );

    await expect(
      buildMcpContext({
        projectRoot,
        pack: "official-ai-video"
      })
    ).rejects.toThrow("missing Step directory: 01_概念策划");
  });
  test("exposes LibTV progress and summary fields through MCP context", async () => {
    const projectRoot = await createChineseMcpProject();
    await writeState(projectRoot, {
      version: 1,
      projectUuid: "mock-project",
      anchors: [],
      keyframes: [{
        groupId: "group-001",
        shotId: "shot-001",
        keyframeId: "keyframe-01",
        sourcePath: "04_关键帧生成/00_图片发片提示词总单.md",
        prompt: "test",
        referenceTokens: [],
        nodeId: "i-keyframe-1",
        status: "generating",
        taskId: "task-1",
        progressPercent: 42,
        generationError: undefined,
        attempts: 1
      }],
      videos: [{
        groupId: "group-001",
        shotId: "shot-001",
        sourcePath: "05_视频生成/00_视频发片提示词总单.md",
        prompt: "test",
        referenceTokens: [],
        keyframePaths: [],
        nodeId: "v-video-1",
        status: "generated",
        taskId: "task-2",
        progressPercent: 100,
        attempts: 1
      }],
      updatedAt: new Date().toISOString()
    });
    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    expect(context.libtv.available).toBe(true);
    expect(context.libtv.keyframes[0]).toMatchObject({
      id: "group-001/shot-001/keyframe-01",
      status: "generating",
      taskId: "task-1",
      progressPercent: 42,
      attempts: 1
    });
    expect(context.libtv.videos[0]).toMatchObject({
      id: "group-001/shot-001",
      status: "generated",
      taskId: "task-2",
      progressPercent: 100
    });
    expect(context.libtv.summary?.keyframes.generating).toBe(1);
    expect(context.libtv.summary?.videos.generated).toBe(1);
  });

  test("D1: buildMcpContext scans content tree only once and buildMcpLibtvContext performs zero tree scans", async () => {
    const projectRoot = await createChineseMcpProject();
    const treeSpy = vi.spyOn(contentTreeModule, "buildContentTree");
    const modeSpy = vi.spyOn(contentTreeModule, "resolveContentMode");

    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    expect(context.shots).toHaveLength(3);
    expect(context.shots[0]?.sceneId).toBe("scene-001");
    expect(treeSpy).toHaveBeenCalledTimes(1);
    expect(modeSpy).toHaveBeenCalledTimes(1);

    treeSpy.mockClear();
    modeSpy.mockClear();
    const libtv = await buildMcpLibtvContext(projectRoot);
    expect(libtv.available).toBe(false);
    expect(treeSpy).toHaveBeenCalledTimes(0);
    expect(modeSpy).toHaveBeenCalledTimes(0);
  });

  test("D2: respects workflow.keyframe_mode skip (hybrid explicit keyframes preserved) and exposes lightweight shot-overrides summary without manualPrompt", async () => {
    const projectRoot = await createChineseMcpProject();
    const configPath = path.join(projectRoot, "project.config.yaml");
    const existingCfg = await fs.readFile(configPath, "utf8");
    await fs.writeFile(
      configPath,
      existingCfg.replace("  enhanced_flow:\n    enabled: true", "  enhanced_flow:\n    enabled: true\n  keyframe_mode: skip"),
      "utf8"
    );

    // shot-001: placeholder keyframe without prompt -> filtered out under keyframe_mode: skip
    // shot-002: explicit keyframe prompt -> kept even under keyframe_mode: skip (hybrid補帧)
    const shot002SbPath = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002", "分镜-01.md");
    await fs.writeFile(
      shot002SbPath,
      [
        "# 分镜-01：显式补帧",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：特写。",
        "",
        "## 二、本段关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：落笔",
        "",
        "```text",
        "特写镜头，毛笔落在宣纸上。",
        "```",
        "",
        "#### 关键帧 02",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：待删帧",
        "",
        "```text",
        "待删关键帧提示词。",
        "```"
      ].join("\n"),
      "utf8"
    );

    // Write desktop overrides with locked prompts, deleted keyframe, custom ref order, reset-to-auto, and skipKeyframes
    const fakeSecretRef = ["C:", "Users", "secret", "ref.png"].join("\\");
    await fs.outputFile(
      path.join(projectRoot, ".avw", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": {
              video: {
                syncMode: "auto",
                manualPrompt: "STALE_AUTO_PROMPT_MUST_NOT_LEAK"
              }
            },
            "shot-002": {
              deletedKeyframeIds: ["keyframe-02"],
              keyframes: [
                {
                  id: "keyframe-01",
                  syncMode: "manual-locked",
                  manualPrompt: "SECRET_LONG_KF_PROMPT_MUST_NOT_APPEAR"
                },
                {
                  id: "keyframe-02",
                  syncMode: "manual-locked",
                  manualPrompt: "DELETED_KF_PROMPT"
                }
              ],
              video: {
                syncMode: "manual-locked",
                manualPrompt: "SECRET_LONG_VIDEO_PROMPT_MUST_NOT_APPEAR",
                referenceOrder: [{ id: "ref-1", path: fakeSecretRef }]
              }
            },
            "shot-003": {
              skipKeyframes: true
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const context = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    const serialized = JSON.stringify(context);
    expect(serialized).not.toContain("SECRET_LONG_KF_PROMPT_MUST_NOT_APPEAR");
    expect(serialized).not.toContain("SECRET_LONG_VIDEO_PROMPT_MUST_NOT_APPEAR");
    expect(serialized).not.toContain("STALE_AUTO_PROMPT_MUST_NOT_LEAK");
    expect(serialized).not.toContain(fakeSecretRef);

    const shot1 = context.shots.find((s) => s.id === "shot-001")!;
    expect(shot1.sceneId).toBe("scene-001");
    expect(shot1.storyboards?.[0]?.keyframes).toEqual([]);
    expect(shot1.effectiveKeyframeSkipped).toBe(true);
    expect(shot1.sourcePaths.imagePrompts).toEqual([]);
    expect(shot1.sourcePaths.imagePrompt).toBe("");
    expect(shot1.overrides).toBeUndefined();

    const shot2 = context.shots.find((s) => s.id === "shot-002")!;
    expect(shot2.storyboards?.[0]?.keyframes).toEqual(["keyframe-01"]);
    expect(shot2.effectiveKeyframeSkipped).toBeUndefined();
    expect(shot2.sourcePaths.imagePrompts).toEqual(["04_关键帧生成/00_图片发片提示词总单.md"]);
    expect(shot2.overrides).toEqual({
      deletedKeyframeIds: ["keyframe-02"],
      lockedKeyframeIds: ["keyframe-01"],
      videoPromptLocked: true,
      videoSyncMode: "manual-locked",
      hasCustomReferenceOrder: true
    });

    const shot3 = context.shots.find((s) => s.id === "shot-003")!;
    expect(shot3.effectiveKeyframeSkipped).toBe(true);
    expect(shot3.overrides).toEqual({ skipKeyframes: true });
  });

  test("P1-2: after assembleContentTree, enabling skipKeyframes / keyframe_mode skip / deletedKeyframeIds without re-assembling keeps imagePrompts consistent", async () => {
    const projectRoot = await createChineseMcpProject();
    // Write explicit prompts on shot-001 (1 kf) and shot-002 (2 kfs); leave shot-003 with placeholder keyframe (no prompt)
    const shot001Sb = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-001", "分镜-01.md");
    await fs.writeFile(
      shot001Sb,
      [
        "# 分镜-01：镜头 001 第 1 段",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：中景。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：起势",
        "",
        "```text",
        "镜头 001 关键帧 01 提示词。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );
    const shot002Sb = path.join(projectRoot, "03_分镜与镜头", "场-001", "镜头组-001", "镜头-002", "分镜-01.md");
    await fs.writeFile(
      shot002Sb,
      [
        "# 分镜-01：镜头 002 第 1 段",
        "",
        "## 一、本段正文（画面与动作）",
        "",
        "- **景别与视角**：特写。",
        "",
        "## 二、关键帧",
        "",
        "#### 关键帧 01",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：落笔",
        "",
        "```text",
        "镜头 002 关键帧 01 提示词。",
        "```",
        "",
        "#### 关键帧 02",
        "",
        "- 对应分镜：分镜 1",
        "- 关键时刻：抬笔",
        "",
        "```text",
        "镜头 002 关键帧 02 提示词。",
        "```",
        ""
      ].join("\n"),
      "utf8"
    );

    // First assemble so 04_关键帧生成/00_图片发片提示词总单.md contains dispatch4 sections for all 3 shots
    await assembleContentTree(projectRoot, { force: true, skipBackup: true });
    const beforeContext = await buildMcpContext({ projectRoot, pack: "official-ai-video" });
    expect(beforeContext.shots.find((s) => s.id === "shot-001")?.sourcePaths.imagePrompts).toEqual([
      "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01"
    ]);
    expect(beforeContext.shots.find((s) => s.id === "shot-002")?.sourcePaths.imagePrompts).toEqual([
      "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01",
      "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-02"
    ]);
    expect(beforeContext.shots.find((s) => s.id === "shot-003")?.sourcePaths.imagePrompts).toEqual([
      "04_关键帧生成/00_图片发片提示词总单.md#shot-003-keyframe-01"
    ]);

    // Now enable skipKeyframes on shot-001, delete keyframe-02 on shot-002, and set keyframe_mode: skip WITHOUT re-assembling
    const configPath = path.join(projectRoot, "project.config.yaml");
    const existingCfg = await fs.readFile(configPath, "utf8");
    await fs.writeFile(
      configPath,
      existingCfg.replace("  enhanced_flow:\n    enabled: true", "  enhanced_flow:\n    enabled: true\n  keyframe_mode: skip"),
      "utf8"
    );
    await fs.outputFile(
      path.join(projectRoot, ".avw", "shot-overrides.json"),
      JSON.stringify(
        {
          version: 1,
          shots: {
            "shot-001": { skipKeyframes: true },
            "shot-002": { deletedKeyframeIds: ["keyframe-02"] }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const afterContext = await buildMcpContext({ projectRoot, pack: "official-ai-video" });

    const shot1 = afterContext.shots.find((s) => s.id === "shot-001")!;
    expect(shot1.effectiveKeyframeSkipped).toBe(true);
    expect(shot1.storyboards?.[0]?.keyframes).toEqual([]);
    expect(shot1.sourcePaths.imagePrompts).toEqual([]);
    expect(shot1.sourcePaths.imagePrompt).toBe("");

    const shot3 = afterContext.shots.find((s) => s.id === "shot-003")!;
    expect(shot3.effectiveKeyframeSkipped).toBe(true);
    expect(shot3.storyboards?.[0]?.keyframes).toEqual([]);
    expect(shot3.sourcePaths.imagePrompts).toEqual([]);
    expect(shot3.sourcePaths.imagePrompt).toBe("");

    const shot2 = afterContext.shots.find((s) => s.id === "shot-002")!;
    expect(shot2.effectiveKeyframeSkipped).toBeUndefined();
    expect(shot2.storyboards?.[0]?.keyframes).toEqual(["keyframe-01"]);
    expect(shot2.sourcePaths.imagePrompts).toEqual([
      "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01"
    ]);
    expect(shot2.sourcePaths.imagePrompt).toBe("04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01");
  });

});
