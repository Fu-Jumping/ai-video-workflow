import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { DEFAULT_VIDEO_PLATFORM, SUPPORTED_PLATFORMS } from "../src/lib/constants.js";
import { createProject, renderInitNextSteps } from "../src/lib/init.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("createProject", () => {
  test("uses Seedance as the supported default video platform", () => {
    expect(DEFAULT_VIDEO_PLATFORM).toBe("seedance");
    expect(SUPPORTED_PLATFORMS).toContain("seedance");
  });

  test.each([
    "",
    "   ",
    ".",
    "..",
    "../escape",
    "..\\escape",
    "nested/demo",
    "nested\\demo",
    "C:\\escape",
    "\\\\server\\share",
    "CON",
    "con.txt",
    "trailing-dot.",
    "trailing-space ",
    "bad\u0000name",
    "bad\u001fname",
    "bad\u200bname"
  ])("rejects unsafe project directory name %j", async (projectName) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-name-"));
    tempRoots.push(root);
    const possibleTarget = path.resolve(root, projectName);
    if (
      possibleTarget !== root &&
      possibleTarget.startsWith(`${root}${path.sep}`) &&
      !/[\u0000-\u001f\u007f]/.test(projectName)
    ) {
      tempRoots.push(possibleTarget);
    }

    await expect(
      createProject({
        targetRoot: root,
        projectName,
        pack: "official-ai-video",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "runway"
      })
    ).rejects.toThrow();

    await expect(fs.pathExists(path.join(root, "project.config.yaml"))).resolves.toBe(false);
  });

  test("accepts readable Chinese names with internal spaces", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-readable-name-"));
    tempRoots.push(root);

    await createProject({
      targetRoot: root,
      projectName: "中文 项目",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway"
    });

    await expect(fs.pathExists(path.join(root, "中文 项目", "project.config.yaml"))).resolves.toBe(true);
  });

  test("rejects an existing file target without writing project files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-file-target-"));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, "demo"), "user file\n", "utf8");

    await expect(
      createProject({
        targetRoot: root,
        projectName: "demo",
        pack: "official-ai-video",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "runway"
      })
    ).rejects.toThrow("not a directory");

    await expect(fs.readFile(path.join(root, "demo"), "utf8")).resolves.toBe("user file\n");
  });

  test("rejects a non-empty target directory without overwriting user files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-nonempty-target-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "demo");
    await fs.ensureDir(projectRoot);
    await fs.writeFile(path.join(projectRoot, "README.md"), "# User Draft\n", "utf8");

    await expect(
      createProject({
        targetRoot: root,
        projectName: "demo",
        pack: "official-ai-video",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "runway"
      })
    ).rejects.toThrow("not empty");

    await expect(fs.readFile(path.join(projectRoot, "README.md"), "utf8")).resolves.toBe("# User Draft\n");
    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(false);
  });

  test("rejects a target directory that already contains Git metadata", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-git-target-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "demo");
    await fs.ensureDir(path.join(projectRoot, ".git"));
    await fs.writeFile(path.join(projectRoot, ".git", "config"), "[core]\n", "utf8");

    await expect(
      createProject({
        targetRoot: root,
        projectName: "demo",
        pack: "official-ai-video",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "runway"
      })
    ).rejects.toThrow("contains .git");

    await expect(fs.readFile(path.join(projectRoot, ".git", "config"), "utf8")).resolves.toBe("[core]\n");
    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(false);
  });

  test("force allows non-empty target initialization and preserves unrelated user files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-force-nonempty-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "demo");
    await fs.ensureDir(projectRoot);
    await fs.writeFile(path.join(projectRoot, "user-notes.txt"), "keep me\n", "utf8");

    await createProject({
      targetRoot: root,
      projectName: "demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway",
      force: true
    });

    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(true);
    await expect(fs.readFile(path.join(projectRoot, "user-notes.txt"), "utf8")).resolves.toBe("keep me\n");
  });

  test("force allows .git target initialization but does not remove .git", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-force-git-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "demo");
    await fs.ensureDir(path.join(projectRoot, ".git"));
    await fs.writeFile(path.join(projectRoot, ".git", "config"), "[core]\n", "utf8");

    await createProject({
      targetRoot: root,
      projectName: "demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway",
      force: true
    });

    await expect(fs.readFile(path.join(projectRoot, ".git", "config"), "utf8")).resolves.toBe("[core]\n");
    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(true);
  });

  test("rejects repeat initialization of an existing project", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-repeat-"));
    tempRoots.push(root);

    await createProject({
      targetRoot: root,
      projectName: "demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway"
    });
    const originalConfig = await fs.readFile(path.join(root, "demo", "project.config.yaml"), "utf8");

    await expect(
      createProject({
        targetRoot: root,
        projectName: "demo",
        pack: "official-ai-video",
        ide: "cursor",
        imagePlatform: "luma",
        videoPlatform: "minimax",
        force: true
      })
    ).rejects.toThrow("already an cranefilm project");

    await expect(fs.readFile(path.join(root, "demo", "project.config.yaml"), "utf8")).resolves.toBe(originalConfig);
  });

  test("rejects nested project creation inside an existing project", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-nested-"));
    tempRoots.push(root);

    await createProject({
      targetRoot: root,
      projectName: "parent",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway"
    });

    await expect(
      createProject({
        targetRoot: path.join(root, "parent"),
        projectName: "child",
        pack: "official-ai-video",
        ide: "codex",
        imagePlatform: "openai",
        videoPlatform: "runway",
        force: true
      })
    ).rejects.toThrow("nested project");

    await expect(fs.pathExists(path.join(root, "parent", "child"))).resolves.toBe(false);
  });

  test("allows initialization into an existing empty directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-empty-target-"));
    tempRoots.push(root);
    await fs.ensureDir(path.join(root, "demo"));

    await createProject({
      targetRoot: root,
      projectName: "demo",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway"
    });

    await expect(fs.pathExists(path.join(root, "demo", "project.config.yaml"))).resolves.toBe(true);
  });

  test("creates the default project skeleton, config, and codex runtime layers", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-"));
    tempRoots.push(root);

    await createProject({
      targetRoot: root,
      projectName: "demo-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway"
    });

    const projectRoot = path.join(root, "demo-project");
    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究", "00_研究总览.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究", "04_创作简报.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "01_概念策划"))).resolves.toBe(true);
    // D64 目录契约：02_世界设定/ 顶层仅自动总表 + 四类实体目录（无平铺模板、无 _媒体/）。
    await expect(fs.readdir(path.join(projectRoot, "02_世界设定"))).resolves.toEqual(
      expect.arrayContaining(["00_设定总表.md", "角色", "场景", "道具", "风格"])
    );
    await expect(fs.pathExists(path.join(projectRoot, "02_世界设定", "角色设定.md"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "02_世界设定", "场景设定.md"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "02_世界设定", "道具清单.md"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "02_世界设定", "_媒体"))).resolves.toBe(false);
    // D64 目录契约：03_分镜与镜头/ 只播种两张总表，不留空的 镜头组-001 或旧索引文件。
    await expect(fs.readdir(path.join(projectRoot, "03_分镜与镜头"))).resolves.toEqual(["00_镜头总表.md", "01_分镜总表.md"]);
    await expect(fs.pathExists(path.join(projectRoot, "03_分镜与镜头", "镜头组-001"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "03_分镜脚本"))).resolves.toBe(false);
    // D64 目录契约：04_关键帧生成/ 顶层仅自动生成发片提示词总单；05_视频生成/ 含总单与 _衔接帧/。
    await expect(fs.readdir(path.join(projectRoot, "04_关键帧生成"))).resolves.toEqual(["00_图片发片提示词总单.md"]);
    await expect(fs.readdir(path.join(projectRoot, "05_视频生成"))).resolves.toEqual(["00_视频发片提示词总单.md", "_衔接帧"]);
    await expect(fs.pathExists(path.join(projectRoot, "04_图片提示词"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "05_视频提示词"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "06_执行计划", "00_执行计划.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "07_发布物料", "00_发布总表.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "07_发布物料", "01_标题.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "07_发布物料", "02_简介正文.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "07_发布物料", "03_话题标签.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "07_发布物料", "04_封面文案.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".codex", "cranefilm", "WORKFLOW_OVERVIEW.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".codex", "skills", "film-workflow", "SKILL.md"))).resolves.toBe(true);

    const readme = await fs.readFile(path.join(projectRoot, "README.md"), "utf8");
    expect(readme).toContain("这是一个由 `cranefilm` 生成的 AI 视频创作项目");
    expect(readme).toContain("决策访谈");
    expect(readme).toContain("00_前期研究/00_研究总览.md");
    expect(readme).toContain("01_概念策划/剧本.md");
    expect(readme).toContain("_views/obsidian/");
    expect(readme).toContain("02_世界设定/00_设定总表.md");
    expect(readme).toContain("03_分镜与镜头/");
    expect(readme).toContain("04_关键帧生成/00_图片发片提示词总单.md");
    expect(readme).toContain("05_视频生成/00_视频发片提示词总单.md");

    const settingOverview = await fs.readFile(path.join(projectRoot, "02_世界设定", "00_设定总表.md"), "utf8");
    expect(settingOverview).toContain("设定总表");
    expect(settingOverview).toContain("<!-- avw:auto:hash=");
    const imagePromptSheet = await fs.readFile(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"), "utf8");
    expect(imagePromptSheet).toContain("自动生成");
    expect(imagePromptSheet).toContain("content assemble");
    expect(imagePromptSheet).toContain("<!-- avw:auto:hash=");
    const videoPromptSheet = await fs.readFile(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    expect(videoPromptSheet).toContain("自动生成");
    expect(videoPromptSheet).toContain("content assemble");
    expect(videoPromptSheet).toContain("<!-- avw:auto:hash=");

    // 工作记录（C4／C6）：说明、修改提案模板与交接模板随初始化播种；提案模板不得落进 待确认/。
    await expect(fs.pathExists(path.join(projectRoot, "工作记录", "探索"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "工作记录", "交接"))).resolves.toBe(true);
    const workRecordGuidePath = path.join(projectRoot, "工作记录", "00_工作记录说明.md");
    await expect(fs.pathExists(workRecordGuidePath)).resolves.toBe(true);
    const workRecordGuide = await fs.readFile(workRecordGuidePath, "utf8");
    expect(workRecordGuide).toContain("工作记录/修改提案/待确认/");
    expect(workRecordGuide).toContain("未确认的提案不得写入正式文件");

    const proposalTemplatePath = path.join(projectRoot, "工作记录", "修改提案", "00_修改提案模板.md");
    await expect(fs.pathExists(proposalTemplatePath)).resolves.toBe(true);
    const proposalTemplate = await fs.readFile(proposalTemplatePath, "utf8");
    expect(proposalTemplate).toContain("未确认不得写入正式文件");
    expect(proposalTemplate).toContain("## 2. 原文与基线");
    expect(proposalTemplate).toContain("## 3. 逐文件改法");
    expect(proposalTemplate).toContain("## 5. 确认范围");
    expect(proposalTemplate).toContain("## 6. 实际写入结果");

    const handoverTemplatePath = path.join(projectRoot, "工作记录", "交接", "00_交接模板.md");
    await expect(fs.pathExists(handoverTemplatePath)).resolves.toBe(true);
    const handoverTemplate = await fs.readFile(handoverTemplatePath, "utf8");
    expect(handoverTemplate).toContain("## 2. 已确认结论");
    expect(handoverTemplate).toContain("## 3. 提案位置");
    expect(handoverTemplate).toContain("## 4. 实际改动");
    expect(handoverTemplate).toContain("## 5. 下一动作");

    const pendingProposalFiles = await fs.readdir(path.join(projectRoot, "工作记录", "修改提案", "待确认"));
    expect(pendingProposalFiles).not.toContain("00_修改提案模板.md");

    const researchOverview = await fs.readFile(path.join(projectRoot, "00_前期研究", "00_研究总览.md"), "utf8");
    expect(researchOverview).toContain("前期研究总览模板");
    const storyKernel = await fs.readFile(path.join(projectRoot, "01_概念策划", "故事内核.md"), "utf8");
    expect(storyKernel).toContain("故事内核模板");
    const script = await fs.readFile(path.join(projectRoot, "01_概念策划", "剧本.md"), "utf8");
    expect(script).toContain("剧本模板");
    const decisionLog = await fs.readFile(path.join(projectRoot, "01_概念策划", "00_决策记录.md"), "utf8");
    expect(decisionLog).toContain("决策记录模板");
    expect(decisionLog).toContain("P0 决策");
    expect(decisionLog).toContain("| pending |");
    const storyKernelHeader = await fs.readFile(path.join(projectRoot, "01_概念策划", "故事内核.md"), "utf8");
    expect(storyKernelHeader).toContain("00_决策记录.md");
    const executionPlan = await fs.readFile(path.join(projectRoot, "06_执行计划", "00_执行计划.md"), "utf8");
    expect(executionPlan).toContain("生产总控表模板");

    const config = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    expect(config).toContain("pack: official-ai-video");
    expect(config).toContain("ide: codex");
    expect(config).toContain("default: openai");
    expect(config).toContain("default: runway");
    expect(config).toContain("research_step:");
    expect(config).toContain("enabled: true");

    const gitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    expect(gitignore).toContain("cranefilm generated and local surfaces");
    expect(gitignore).toContain("_views/");
    expect(gitignore).toContain("00_前期研究/_资料库/*/raw/");

    const nextSteps = renderInitNextSteps({ projectName: "demo-project", projectRoot, ide: "codex", startFrom: "research" });
    expect(nextSteps).toContain("决策访谈");
    expect(nextSteps).toContain("01_概念策划/00_决策记录.md");
  });

  test("can initialize from a complete script without Step 0", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-script-mode-"));
    tempRoots.push(root);

    await createProject({
      targetRoot: root,
      projectName: "script-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "runway",
      startFrom: "script"
    });

    const projectRoot = path.join(root, "script-project");
    await expect(fs.pathExists(path.join(projectRoot, "00_前期研究"))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(projectRoot, "01_概念策划", "故事内核.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "01_概念策划", "剧本.md"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, "01_概念策划", "00_决策记录.md"))).resolves.toBe(true);

    const readme = await fs.readFile(path.join(projectRoot, "README.md"), "utf8");
    expect(readme).toContain("01_概念策划/故事内核.md");
    expect(readme).toContain("01_概念策划/剧本.md");
    expect(readme).not.toContain("00_前期研究/00_研究总览.md");

    const config = await fs.readFile(path.join(projectRoot, "project.config.yaml"), "utf8");
    expect(config).toContain("research_step:");
    expect(config).toContain("enabled: false");
  });

  test("U-022: force init on non-empty dir preserves user-owned files and merges .gitignore; empty dir avoids rmdir", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cranefilm-init-u022-"));
    tempRoots.push(root);
    const projectRoot = path.join(root, "existing-repo");
    await fs.ensureDir(path.join(projectRoot, ".git"));
    await fs.writeFile(path.join(projectRoot, ".git", "config"), "[core]\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "README.md"), "# User Repo README\n\nKeep my docs.\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "AGENTS.md"), "# User Custom AGENTS\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "CLAUDE.md"), "# User Custom CLAUDE\n", "utf8");
    await fs.writeFile(path.join(projectRoot, "GEMINI.md"), "# User Custom GEMINI\n", "utf8");
    await fs.writeFile(path.join(projectRoot, ".gitignore"), "dist-user/\n*.local\n", "utf8");

    await createProject({
      targetRoot: root,
      projectName: "existing-repo",
      pack: "official-ai-video",
      ide: "claude-code",
      imagePlatform: "openai",
      videoPlatform: "seedance",
      force: true
    });

    await expect(fs.readFile(path.join(projectRoot, "README.md"), "utf8")).resolves.toBe("# User Repo README\n\nKeep my docs.\n");
    await expect(fs.readFile(path.join(projectRoot, "AGENTS.md"), "utf8")).resolves.toBe("# User Custom AGENTS\n");
    await expect(fs.readFile(path.join(projectRoot, "CLAUDE.md"), "utf8")).resolves.toBe("# User Custom CLAUDE\n");
    await expect(fs.readFile(path.join(projectRoot, "GEMINI.md"), "utf8")).resolves.toBe("# User Custom GEMINI\n");
    const mergedGitignore = await fs.readFile(path.join(projectRoot, ".gitignore"), "utf8");
    expect(mergedGitignore).toContain("dist-user/");
    expect(mergedGitignore).toContain("*.local");
    expect(mergedGitignore).toContain("cranefilm generated and local surfaces");
    expect(mergedGitignore).toContain(".cranefilm/");
    await expect(fs.pathExists(path.join(projectRoot, "project.config.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json"))).resolves.toBe(true);

    // Existing empty directory: directory itself is preserved in-place (not rmdir'd) and populated cleanly.
    const emptyTarget = path.join(root, "precreated-empty");
    await fs.ensureDir(emptyTarget);
    const statBefore = await fs.stat(emptyTarget);
    await createProject({
      targetRoot: root,
      projectName: "precreated-empty",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "openai",
      videoPlatform: "seedance"
    });
    const statAfter = await fs.stat(emptyTarget);
    expect(statAfter.ino).toBe(statBefore.ino);
    await expect(fs.pathExists(path.join(emptyTarget, "project.config.yaml"))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(emptyTarget, "README.md"))).resolves.toBe(true);
  });
});
