import fs from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  generatedLocalSurfaceIgnoreBlock,
  sharedAgentDocMarkers,
  sharedAgentDocPaths,
  sharedAgentDocsBoundaryPath,
  sharedAgentDocsDir,
  sharedAgentDocsHandoffPath,
  sharedAgentDocsReadmePath,
  sharedAgentEntryContent,
  sharedAgentEntryMarkers,
  sharedAgentEntryMergeBlock,
  sharedAiWorkspaceDocs
} from "../src/lib/agent-workspace.js";
import { STEP6_PACKAGING_DIR, TRANSITION_FRAMES_DIR } from "../src/lib/constants.js";
import { createProject } from "../src/lib/init.js";
import { readProjectConfig } from "../src/lib/project-config.js";
import { syncProject } from "../src/lib/sync.js";
import { verifyProject } from "../src/lib/verify.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..", "..", "..");
const packRoot = path.join(repoRoot, "packs", "official-ai-video");

const tempRoots: string[] = [];

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function listPackMarkdownFiles(subDir: string): Promise<string[]> {
  const root = path.join(packRoot, subDir);
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        results.push(fullPath);
      }
    }
  }
  await walk(root);
  return results;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.remove(dir)));
});

describe("official-ai-video pack purification and 4-way consistency", () => {
  it("contains no ancient costume leftovers or hardcoded --stylize 200 across skills, templates, and workflow", async () => {
    const forbiddenTerms = [
      "关羽",
      "易水河",
      "乌江渡口",
      "致远舰",
      "乌骓马",
      "汴京",
      "玄色甲胄",
      "现代军装",
      "现代服装",
      "现代服饰",
      "--stylize 200"
    ];

    const files = [
      ...(await listPackMarkdownFiles("skills")),
      ...(await listPackMarkdownFiles("skills-longform")),
      ...(await listPackMarkdownFiles("templates")),
      ...(await listPackMarkdownFiles("workflow"))
    ];
    expect(files.length).toBeGreaterThan(20);

    for (const filePath of files) {
      const content = await fs.readFile(filePath, "utf8");
      for (const term of forbiddenTerms) {
        expect(content, `${path.relative(packRoot, filePath)} should not contain ${term}`).not.toContain(term);
      }
    }
  });

  it("fixes Step 7 publish template links to point to ../03_分镜与镜头/ instead of 03_分镜脚本/镜头组-001", async () => {
    const step7Files = ["00_发布总表.md", "01_标题.md", "02_简介正文.md", "03_话题标签.md", "04_封面文案.md"];
    for (const file of step7Files) {
      const content = await fs.readFile(path.join(packRoot, "templates", "07_发布物料", file), "utf8");
      expect(content).not.toContain("03_分镜脚本/镜头组-001");
      expect(content).not.toContain("../内容/");
      expect(content).toContain("../03_分镜与镜头/01_分镜总表.md");
    }
  });

  it("aligns Step 5 section order 100% across skill, longform, template, workflow-spec, and quality-gates", async () => {
    const expectedHeadings = ["元信息", "可复制提示词", "负面约束", "平台执行设置", "参考素材映射"];

    const templateContent = await fs.readFile(path.join(packRoot, "templates", "05_视频生成", "00_视频发片提示词总单.md"), "utf8");
    const positions = expectedHeadings.map((heading) => {
      const match = new RegExp(`^#### ${heading}\\r?$`, "mu").exec(templateContent);
      return match?.index ?? -1;
    });
    for (let i = 0; i < positions.length; i++) {
      expect(positions[i]).toBeGreaterThan(-1);
      if (i > 0) {
        expect(positions[i]).toBeGreaterThan(positions[i - 1]!);
      }
    }
    expect(templateContent).toContain("<!-- avw:dispatch:start kind=video ");
    expect(templateContent).toMatch(/^#### 画布执行卡\r?$/mu);
    expect(templateContent).toMatch(/^#### 媒体预览\r?$/mu);

    const skillContent = await fs.readFile(path.join(packRoot, "skills", "film-video-prompter", "SKILL.md"), "utf8");
    const longformContent = await fs.readFile(path.join(packRoot, "skills-longform", "film-video-prompter.md"), "utf8");
    const specContent = await fs.readFile(path.join(packRoot, "workflow", "workflow-spec.md"), "utf8");
    const gatesContent = await fs.readFile(path.join(packRoot, "workflow", "quality-gates.md"), "utf8");

    const assertMonotonicIndices = (indices: number[]): void => {
      expect(indices[0]).toBeGreaterThan(-1);
      for (let i = 1; i < indices.length; i++) {
        expect(indices[i]).toBeGreaterThan(indices[i - 1]!);
      }
    };

    const skillOrderIdx = expectedHeadings.map((h) => skillContent.indexOf(`\`${h}\``));
    assertMonotonicIndices(skillOrderIdx);

    const longformSectionStart = longformContent.indexOf("### 固定文件区块");
    const longformSection = longformContent.slice(longformSectionStart, longformSectionStart + 260);
    const longformIdx = expectedHeadings.map((h) => longformSection.indexOf(`\`${h}\``));
    assertMonotonicIndices(longformIdx);

    const specOrderIdx = expectedHeadings.map((h) => specContent.indexOf(`\`${h}\``, specContent.indexOf("## 3.2 Step 5 Seedance 合同")));
    assertMonotonicIndices(specOrderIdx);

    const gatesOrderIdx = expectedHeadings.map((h) => gatesContent.indexOf(`\`${h}\``, gatesContent.indexOf("### 5.0 Seedance 视频提示词合同")));
    assertMonotonicIndices(gatesOrderIdx);
  });

  it("encodes the 7 production rules and new Step 1/2/6 templates in both skills and skills-longform", async () => {
    const settingOverview = await fs.readFile(path.join(packRoot, "templates", "02_世界设定", "00_设定总表.md"), "utf8");
    expect(settingOverview).toContain("设定总表");
    expect(settingOverview).toContain("道具");
    const propTemplate = await fs.readFile(path.join(packRoot, "templates", "02_世界设定", "道具", "道具示例", "00_道具示例.md"), "utf8");
    expect(propTemplate).toContain("道具示例");
    expect(propTemplate).toContain("prop-");
    expect(propTemplate).toContain("一图一标记");

    const sandboxTemplate = await fs.readFile(path.join(packRoot, "templates", "01_概念策划", "01_自由抽卡沙盒.md"), "utf8");
    expect(sandboxTemplate).toContain("自由抽卡对比沙盒");
    expect(sandboxTemplate).toContain("导演镜头灵感备忘区");

    const edlTemplate = await fs.readFile(path.join(packRoot, "templates", "06_执行计划", "03_剪映后期剪辑清单.md"), "utf8");
    expect(edlTemplate).toContain("06_执行计划/包装物料/");

    const shotTemplate = await fs.readFile(
      path.join(packRoot, "templates", "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "00_镜头-NNN.md"),
      "utf8"
    );
    expect(shotTemplate).toContain("<!-- avw:manual:start name=自定义负面约束 -->");
    expect(shotTemplate).toContain("<!-- avw:auto:start name=完整视频提示词预览 -->");

    for (const pair of [
      ["skills/film-setter/SKILL.md", "skills-longform/film-setter.md"],
      ["skills/film-storyboarder/SKILL.md", "skills-longform/film-storyboarder.md"],
      ["skills/film-video-prompter/SKILL.md", "skills-longform/film-video-prompter.md"]
    ]) {
      const skillText = await fs.readFile(path.join(packRoot, pair[0]!), "utf8");
      const longformText = await fs.readFile(path.join(packRoot, pair[1]!), "utf8");
      expect(skillText).toContain("一图一标记");
      expect(longformText).toContain("一图一标记");
      expect(skillText).toContain("05_视频生成/_衔接帧/");
      expect(longformText).toContain("05_视频生成/_衔接帧/");
    }

    const plannerSkill = await fs.readFile(path.join(packRoot, "skills", "film-planner", "SKILL.md"), "utf8");
    const plannerLongform = await fs.readFile(path.join(packRoot, "skills-longform", "film-planner.md"), "utf8");
    expect(plannerSkill).toContain("自由抽卡对比沙盒");
    expect(plannerLongform).toContain("自由抽卡对比沙盒");
    expect(plannerSkill).toContain("导演镜头灵感备忘区");
    expect(plannerLongform).toContain("导演镜头灵感备忘区");
  });

  it("D4-07(a): forbids ### 关键帧 mis-demonstrations across official-ai-video pack", async () => {
    const files = [
      ...(await listPackMarkdownFiles("skills")),
      ...(await listPackMarkdownFiles("skills-longform")),
      ...(await listPackMarkdownFiles("templates")),
      ...(await listPackMarkdownFiles("workflow"))
    ];
    expect(files.length).toBeGreaterThan(20);

    for (const filePath of files) {
      const content = await fs.readFile(filePath, "utf8");
      const rel = path.relative(packRoot, filePath).replace(/\\/gu, "/");
      const lines = content.split(/\r?\n/u);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        expect(line, `${rel}:${i + 1} must not use H3 ### 关键帧 heading`).not.toMatch(
          /^###\s*关键帧(?:\s*(?:NN|\d+))?\s*$/u
        );
        expect(line, `${rel}:${i + 1} must not show inline \`### 关键帧\` example`).not.toMatch(
          /`###\s*关键帧(?:\s*(?:NN|\d+))?`/u
        );
      }
    }
  });

  it("D4-07(b): enforces verbatim 7-section H2 parity across all 9 dual-layer skills", async () => {
    const skillDirs = (await fs.readdir(path.join(packRoot, "skills"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const longformFiles = (await fs.readdir(path.join(packRoot, "skills-longform"), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name.replace(/\.md$/u, ""))
      .sort();

    expect(skillDirs).toHaveLength(9);
    expect(longformFiles).toEqual(skillDirs);

    const expectedH2 = [
      "## 适用场景 / Use When",
      "## 触发条件 / Trigger Conditions",
      "## 不适用场景 / Do Not Use When",
      "## 输入",
      "## 输出",
      "## 核心规则",
      "## 与总规范的关系 / 规则来源"
    ];

    const extractH2 = (markdown: string): string[] =>
      markdown
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("## "));

    for (const skillName of skillDirs) {
      const skillMd = await fs.readFile(path.join(packRoot, "skills", skillName, "SKILL.md"), "utf8");
      const longformMd = await fs.readFile(path.join(packRoot, "skills-longform", `${skillName}.md`), "utf8");
      const skillH2 = extractH2(skillMd);
      const longformH2 = extractH2(longformMd);
      expect(skillH2, `${skillName} SKILL.md H2 sections`).toEqual(expectedH2);
      expect(longformH2, `${skillName} skills-longform H2 sections`).toEqual(skillH2);
    }
  });

  it("D4-07(c): enforces 1:1 bidirectional parity between template-index.md and packs/official-ai-video/templates/**", async () => {
    const indexContent = await fs.readFile(path.join(packRoot, "workflow", "indexes", "template-index.md"), "utf8");
    const indexedPaths = [...indexContent.matchAll(/^-\s+`([^`]+\.md)`\s*$/gmu)]
      .map((match) => match[1]!.replace(/\\/gu, "/"))
      .sort();

    const actualTemplateFiles = (await listPackMarkdownFiles("templates"))
      .map((fullPath) => path.relative(path.join(packRoot, "templates"), fullPath).replace(/\\/gu, "/"))
      .sort();

    expect(indexedPaths.length).toBeGreaterThanOrEqual(40);
    expect(new Set(indexedPaths).size).toBe(indexedPaths.length);
    expect(indexedPaths).toEqual(actualTemplateFiles);
  });

  it("D4-07(d) & D4-06: official example .gitignore includes every non-comment rule of generatedLocalSurfaceIgnoreBlock", async () => {
    const exampleGitignore = await fs.readFile(
      path.join(repoRoot, "examples", "官方示例-云上早市", ".gitignore"),
      "utf8"
    );
    const actualLines = new Set(
      exampleGitignore
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
    );
    const expectedEntries = generatedLocalSurfaceIgnoreBlock
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));

    expect(expectedEntries.length).toBe(56);
    expect(expectedEntries).toEqual(
      expect.arrayContaining([
        "02_世界设定/**/*.png",
        "04_关键帧生成/**/*.png",
        "05_视频生成/**/*.mp4",
        ".agents/",
        "GEMINI.md",
        ".windsurfrules",
        ".clinerules",
        ".github/copilot-instructions.md"
      ])
    );
    for (const entry of expectedEntries) {
      expect(actualLines.has(entry), `examples/官方示例-云上早市/.gitignore missing rule: ${entry}`).toBe(true);
    }
  });

  it("syncs review push, shot-overrides lock boundaries, and IDE READMEs across all 8 step skills and official example", async () => {
    const stepSkills = [
      "film-researcher",
      "film-planner",
      "film-setter",
      "film-storyboarder",
      "film-image-prompter",
      "film-video-prompter",
      "film-producer",
      "film-publisher"
    ];

    for (const skillName of stepSkills) {
      for (const relPath of [
        path.join("skills", skillName, "SKILL.md"),
        path.join("skills-longform", `${skillName}.md`)
      ]) {
        const content = await fs.readFile(path.join(packRoot, relPath), "utf8");
        expect(content, `${relPath} should mention review push`).toContain("review push");
        expect(content, `${relPath} should mention review_push`).toContain("review_push");
        expect(content, `${relPath} should mention 待返修批注.md`).toContain("待返修批注.md");
      }
    }

    const imageSkill = await fs.readFile(path.join(packRoot, "skills", "film-image-prompter", "SKILL.md"), "utf8");
    expect(imageSkill).toContain("packs/official-ai-video/skills-longform/film-image-prompter.md");

    for (const skillName of ["film-workflow", "film-storyboarder", "film-image-prompter", "film-video-prompter", "film-setter", "film-producer"]) {
      for (const relPath of [
        path.join("skills", skillName, "SKILL.md"),
        path.join("skills-longform", `${skillName}.md`)
      ]) {
        const content = await fs.readFile(path.join(packRoot, relPath), "utf8");
        expect(content, `${relPath} should explain .avw/shot-overrides.json`).toContain(".avw/shot-overrides.json");
      }
    }

    for (const ideDir of ["codex", "cursor", "claude-code", "trae"]) {
      const readme = await fs.readFile(path.join(packRoot, "ide-integrations", ideDir, "README.md"), "utf8");
      expect(readme, `${ideDir}/README.md should include review push`).toContain("review push");
      expect(readme, `${ideDir}/README.md should include 待返修批注.md`).toContain("待返修批注.md");
      expect(readme, `${ideDir}/README.md should include .avw/shot-overrides.json`).toContain(".avw/shot-overrides.json");
    }

    const claudeReadme = await fs.readFile(path.join(packRoot, "ide-integrations", "claude-code", "README.md"), "utf8");
    expect(claudeReadme).not.toContain("or project-level config");
    const traeReadme = await fs.readFile(path.join(packRoot, "ide-integrations", "trae", "README.md"), "utf8");
    expect(traeReadme).toContain("- `.trae/rules/ai-video-workflow.md` <-");

    const exampleWorkspaceDir = path.join(repoRoot, "examples", "官方示例-云上早市", "文档", "智能体工作区");
    const exampleWorkspaceFiles = (await fs.readdir(exampleWorkspaceDir)).sort();
    expect(exampleWorkspaceFiles).toEqual(["入口说明.md", "边界与交接.md"].sort());
    const exampleAgents = await fs.readFile(path.join(repoRoot, "examples", "官方示例-云上早市", "AGENTS.md"), "utf8");
    expect(exampleAgents).toContain(".avw/shot-overrides.json");
    expect(exampleAgents).toContain("media ingest");
    expect(exampleAgents).toContain("文档/智能体工作区/边界与交接.md");
    const exampleReadme = await fs.readFile(path.join(repoRoot, "examples", "官方示例-云上早市", "README.md"), "utf8");
    expect(exampleReadme).toContain("ai-video-workflow content assemble --project .");
    expect(exampleReadme).toContain("ai-video-workflow review push --project .");
    expect(exampleReadme).toContain("ai-video-workflow media ingest --project .");
  });
});

describe("agent-workspace slimming and sync backward compatibility", () => {
  it("exports slim 2-file workspace paths without referencing removed 边界说明.md", () => {
    expect(sharedAgentDocPaths).toEqual([
      `${sharedAgentDocsDir}/入口说明.md`,
      `${sharedAgentDocsDir}/边界与交接.md`
    ]);
    expect(sharedAgentDocsReadmePath).toBe(`${sharedAgentDocsDir}/入口说明.md`);
    expect(sharedAgentDocsBoundaryPath).toBe(`${sharedAgentDocsDir}/边界与交接.md`);
    expect(sharedAgentDocsHandoffPath).toBe(`${sharedAgentDocsDir}/边界与交接.md`);

    const entry = sharedAgentEntryContent();
    for (const marker of sharedAgentEntryMarkers) {
      expect(entry).toContain(marker);
    }
    expect(entry).not.toContain("边界说明.md");
    expect(sharedAgentEntryMergeBlock()).not.toContain("边界说明.md");

    expect(Object.keys(sharedAiWorkspaceDocs)).toEqual(["入口说明.md", "边界与交接.md"]);
    for (const docContent of Object.values(sharedAiWorkspaceDocs)) {
      for (const marker of sharedAgentDocMarkers) {
        expect(docContent).toContain(marker);
      }
      expect(docContent).not.toContain("边界说明.md");
    }
  });

  it("writes only the 2 core docs for fresh projects and preserves legacy 6-file workspaces", async () => {
    const tempRoot = await makeTempRoot("avw-sync-");
    const stepDirs = ["01_概念策划", "02_世界设定", "03_分镜与镜头", "04_关键帧生成", "05_视频生成", "06_执行计划", "07_发布物料"];
    const freshProject = path.join(tempRoot, "fresh");
    for (const dir of stepDirs) {
      await fs.ensureDir(path.join(freshProject, dir));
    }
    await fs.writeFile(
      path.join(freshProject, "project.config.yaml"),
      "pack: official-ai-video\nide: claude-code\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  enhanced_flow:\n    enabled: true\n",
      "utf8"
    );

    await syncProject({ repoRoot, projectRoot: freshProject, pack: "official-ai-video", ide: "claude-code" });
    const freshDocs = await fs.readdir(path.join(freshProject, sharedAgentDocsDir));
    expect(freshDocs.sort()).toEqual(["入口说明.md", "边界与交接.md"].sort());
    const claudeCommand = await fs.readFile(path.join(freshProject, ".claude", "commands", "ai-video-workflow.md"), "utf8");
    expect(claudeCommand).toContain("边界与交接.md");
    expect(claudeCommand).not.toContain("边界说明.md");

    const legacyProject = path.join(tempRoot, "legacy");
    for (const dir of stepDirs) {
      await fs.ensureDir(path.join(legacyProject, dir));
    }
    await fs.ensureDir(path.join(legacyProject, sharedAgentDocsDir));
    await fs.writeFile(
      path.join(legacyProject, "project.config.yaml"),
      "pack: official-ai-video\nide: codex\nplatforms:\n  image:\n    default: openai\n  video:\n    default: seedance\nworkflow:\n  enhanced_flow:\n    enabled: true\n",
      "utf8"
    );
    const legacyFiles = ["入口说明.md", "边界说明.md", "智能体交接.md", "安全边界.md", "平台矩阵.md", "入口协调.md"];
    for (const name of legacyFiles) {
      await fs.writeFile(
        path.join(legacyProject, sharedAgentDocsDir, name),
        `# legacy ${name}\n标记：ai-video-workflow 共享智能体工作区。\nproject-step-files\n平台记忆不是项目事实源。\n`,
        "utf8"
      );
    }

    await syncProject({ repoRoot, projectRoot: legacyProject, pack: "official-ai-video", ide: "codex" });
    const afterLegacyDocs = await fs.readdir(path.join(legacyProject, sharedAgentDocsDir));
    expect(afterLegacyDocs.sort()).toEqual(legacyFiles.sort());
    expect(await fs.pathExists(path.join(legacyProject, sharedAgentDocsDir, "边界与交接.md"))).toBe(false);
  });
});

describe("init.ts agile profile and directory seeding", () => {
  it("seeds standard projects with setting overview, category dirs, prompt sheets, sandbox, transition dir, packaging dir, and hashed EDL", async () => {
    const tempRoot = await makeTempRoot("avw-init-std-");
    const projectRoot = await createProject({
      targetRoot: tempRoot,
      projectName: "std-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "midjourney",
      videoPlatform: "seedance",
      startFrom: "script"
    });

    const settingOverviewPath = path.join(projectRoot, "02_世界设定", "00_设定总表.md");
    expect(await fs.pathExists(settingOverviewPath)).toBe(true);
    expect(await fs.readFile(settingOverviewPath, "utf8")).toContain("<!-- avw:auto:hash=");
    for (const categoryDir of ["角色", "场景", "道具", "风格"]) {
      expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", categoryDir))).toBe(true);
    }
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "道具清单.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "角色设定.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "02_世界设定", "场景设定.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "04_关键帧生成", "00_图片发片提示词总单.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "05_视频生成", "00_视频发片提示词总单.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "01_概念策划", "01_自由抽卡沙盒.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, TRANSITION_FRAMES_DIR))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, STEP6_PACKAGING_DIR))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "修改提案", "00_修改提案模板.md"))).toBe(true);

    const edlPath = path.join(projectRoot, "06_执行计划", "03_剪映后期剪辑清单.md");
    expect(await fs.pathExists(edlPath)).toBe(true);
    const edlContent = await fs.readFile(edlPath, "utf8");
    expect(edlContent).toContain("<!-- avw:auto:hash=");
  });

  it("supports workflow.profile: agile, keyframe_mode: on_demand, and aspect_ratio without forcing heavy SHA-256 proposal template", async () => {
    const tempRoot = await makeTempRoot("avw-init-agile-");
    const projectRoot = await createProject({
      targetRoot: tempRoot,
      projectName: "agile-project",
      pack: "official-ai-video",
      ide: "codex",
      imagePlatform: "midjourney",
      videoPlatform: "seedance",
      startFrom: "research",
      profile: "agile",
      keyframeMode: "on_demand",
      aspectRatio: "21:9"
    });

    const parsed = await readProjectConfig(projectRoot);
    expect(parsed.issues).toEqual([]);
    expect(parsed.config?.aspect_ratio).toBe("21:9");
    expect(parsed.config?.workflow.profile).toBe("agile");
    expect(parsed.config?.workflow.keyframe_mode).toBe("on_demand");

    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "00_工作记录说明.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "交接", "00_交接模板.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, "工作记录", "修改提案", "00_修改提案模板.md"))).toBe(false);
    expect(await fs.pathExists(path.join(projectRoot, "06_执行计划", "03_剪映后期剪辑清单.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, sharedAgentDocsDir, "边界与交接.md"))).toBe(true);
    expect(await fs.pathExists(path.join(projectRoot, sharedAgentDocsDir, "边界说明.md"))).toBe(false);

    const verification = await verifyProject({ projectRoot, ide: "codex", pack: "official-ai-video" });
    expect(verification.issues).toEqual([]);
    expect(verification.ok).toBe(true);
  });
});
