import fs from "fs-extra";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  CORE_AGENT_SKILL_NAMES,
  EXTRA_HOST_POINTER_SPECS,
  OPEN_STANDARD_SKILLS_DIR,
  sharedAgentDocPaths,
  sharedAgentDocsDir,
  sharedAgentEntryPath
} from "../src/lib/agent-workspace.js";
import {
  DECISION_LOG_FILE,
  SCRIPT_FILE,
  SETTING_CATEGORY_DIR_NAMES,
  SETTING_OVERVIEW_FILE,
  STEP0_FILES,
  STEP4_PROMPT_SHEET_FILE,
  STEP5_PROMPT_SHEET_FILE,
  STEP6_EDL_FILE,
  STEP6_FILES,
  STEP6_PACKAGING_DIR,
  STEP7_FILES,
  STEP_DIRS,
  STORY_KERNEL_FILE,
  SUPPORTED_IDES,
  TRANSITION_FRAMES_DIR,
  WORKFLOW_STEPS
} from "../src/lib/constants.js";
import { renderJianyingEdlMarkdown } from "../src/lib/jianying-edl.js";
import { IDE_RUNTIME_REQUIREMENTS } from "../src/lib/sync.js";
import { parseYaml } from "../src/lib/yaml.js";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const packRoot = path.join(repoRoot, "packs", "official-ai-video");
const scaffoldRoot = path.join(repoRoot, "scaffolds", "workflow-pack");

async function readYaml(filePath: string): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(filePath, "utf8");
  return parseYaml(raw) as Record<string, unknown>;
}

describe("pack metadata, template, duration, and dual-layer skill parity (U-020 / U-098 / U-099 / U-100 / U-101)", () => {
  test("U-099: workflow/step-map.yaml matches WORKFLOW_STEPS constants", async () => {
    const stepMap = await readYaml(path.join(packRoot, "workflow", "step-map.yaml"));
    const steps = stepMap.steps as Array<{ id: string; slug: string; directory: string }>;
    expect(steps).toEqual(
      WORKFLOW_STEPS.map((entry) => ({
        id: `step-${String(entry.step).padStart(2, "0")}`,
        slug: entry.sourceKind,
        directory: entry.directory
      }))
    );
  });

  test("U-099: checks/sync-rules.yaml in official pack and scaffold match CLI sync & host-pointer constants", async () => {
    const packSync = await readYaml(path.join(packRoot, "checks", "sync-rules.yaml"));
    const scaffoldSync = await readYaml(path.join(scaffoldRoot, "checks", "sync-rules.yaml"));
    expect(scaffoldSync).toEqual(packSync);

    const shared = packSync.sharedWorkspace as {
      rootEntry: string;
      docsDir: string;
      requiredDocs: string[];
      openStandardSkillsDir: string;
      managedHostPointers: string[];
    };
    expect(shared.rootEntry).toBe(sharedAgentEntryPath);
    expect(shared.docsDir).toBe(sharedAgentDocsDir);
    expect(shared.requiredDocs).toEqual(sharedAgentDocPaths.map((p) => path.posix.basename(p)));
    expect(shared.openStandardSkillsDir).toBe(OPEN_STANDARD_SKILLS_DIR);
    expect(shared.managedHostPointers).toEqual(EXTRA_HOST_POINTER_SPECS.map((spec) => spec.relPath));

    const targets = packSync.syncTargets as Record<string, Record<string, string>>;
    expect(Object.keys(targets).sort()).toEqual([...SUPPORTED_IDES].sort());
    for (const ide of SUPPORTED_IDES) {
      const reqPaths = IDE_RUNTIME_REQUIREMENTS[ide].map((item) => item.path);
      const skillsDir = targets[ide]!.skillsDir;
      expect(reqPaths.some((p) => p.startsWith(`${skillsDir}/`))).toBe(true);
    }
  });

  test("U-099: checks/project-structure.yaml and checks/required-files.yaml match CLI step & file constants", async () => {
    const packStruct = await readYaml(path.join(packRoot, "checks", "project-structure.yaml"));
    const scaffoldStruct = await readYaml(path.join(scaffoldRoot, "checks", "project-structure.yaml"));
    expect(scaffoldStruct).toEqual(packStruct);

    expect(packStruct.directories).toEqual([...STEP_DIRS]);
    expect(packStruct.step0Files).toEqual([...STEP0_FILES]);
    expect(packStruct.step1Files).toEqual([DECISION_LOG_FILE, STORY_KERNEL_FILE, SCRIPT_FILE]);
    expect(packStruct.step2Structure).toEqual({
      overviewFile: SETTING_OVERVIEW_FILE,
      categoryDirs: [...SETTING_CATEGORY_DIR_NAMES]
    });
    expect(packStruct.step3Files).toEqual(["00_镜头总表.md", "01_分镜总表.md"]);
    expect((packStruct.step4Contract as { promptSheet: string }).promptSheet).toBe(STEP4_PROMPT_SHEET_FILE);
    expect(packStruct.step5Contract).toEqual({
      promptSheet: STEP5_PROMPT_SHEET_FILE,
      transitionFramesDir: TRANSITION_FRAMES_DIR,
      requiredSections: ["元信息", "可复制提示词", "负面约束", "平台执行设置", "参考素材映射"]
    });
    expect(packStruct.step6Files).toEqual([...STEP6_FILES, STEP6_EDL_FILE]);
    expect(packStruct.step6PackagingDir).toBe(STEP6_PACKAGING_DIR);
    expect(packStruct.step7Files).toEqual([...STEP7_FILES]);

    const packRequired = await readYaml(path.join(packRoot, "checks", "required-files.yaml"));
    const scaffoldRequired = await readYaml(path.join(scaffoldRoot, "checks", "required-files.yaml"));
    expect(scaffoldRequired).toEqual(packRequired);
    const requiredFiles = packRequired.requiredFiles as string[];
    expect(requiredFiles).toContain("project.config.yaml");
    expect(requiredFiles).toContain(`01_概念策划/${DECISION_LOG_FILE}`);
    expect(requiredFiles).toContain(`02_世界设定/${SETTING_OVERVIEW_FILE}`);
    expect(requiredFiles).toContain(`04_关键帧生成/${STEP4_PROMPT_SHEET_FILE}`);
    expect(requiredFiles).toContain(`05_视频生成/${STEP5_PROMPT_SHEET_FILE}`);
    expect(requiredFiles).toContain(`06_执行计划/${STEP6_EDL_FILE}`);
    for (const file of STEP7_FILES) {
      expect(requiredFiles).toContain(`07_发布物料/${file}`);
    }
  });

  test("U-020: specs, templates, and bilingual workflow docs have zero 30s hard-ceiling contradictions", async () => {
    const filesToCheck = [
      path.join(packRoot, "workflow", "workflow-spec.md"),
      path.join(packRoot, "workflow", "quality-gates.md"),
      path.join(packRoot, "workflow", "indexes", "template-index.md"),
      path.join(packRoot, "templates", "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN.md"),
      path.join(packRoot, "templates", "03_分镜与镜头", "场-XXX", "镜头组-XXX", "镜头-NNN", "分镜-NN-无关键帧示例.md"),
      path.join(packRoot, "templates", "05_视频生成", "00_视频发片提示词总单.md"),
      path.join(packRoot, "templates", "06_执行计划", "02_视频执行计划.md"),
      path.join(repoRoot, "docs", "en", "generation-platforms", "by-task.md"),
      path.join(repoRoot, "docs", "zh", "generation-platforms", "by-task.md"),
      path.join(repoRoot, "docs", "en", "workflow", "step-03-storyboard.md"),
      path.join(repoRoot, "docs", "zh", "workflow", "step-03-storyboard.md"),
      path.join(repoRoot, "docs", "en", "workflow", "step-05-video-prompts.md"),
      path.join(repoRoot, "docs", "zh", "workflow", "step-05-video-prompts.md")
    ];

    const forbidden = [
      /min\(\s*max_shot_seconds\s*,\s*30\s*\)/u,
      /30\s*秒(?:创作)?硬上限/u,
      /硬上限(?:为)?\s*30\s*秒/u,
      /(?:平台软上限|可配置)?最高\s*30\s*秒/u,
      /≤\s*30\s*秒硬上限/u,
      /30-second\s+(?:creative\s+)?hard\s+ceiling/iu
    ];

    for (const filePath of filesToCheck) {
      const content = await fs.readFile(filePath, "utf8");
      for (const pattern of forbidden) {
        expect(content, `${path.relative(repoRoot, filePath)} matched forbidden ${pattern}`).not.toMatch(pattern);
      }
      expect(content, `${path.relative(repoRoot, filePath)} should declare configurable 120s ceiling`).toMatch(/120\s*(?:秒|seconds)/iu);
    }
  });

  test("U-098: starter and official example default image platform is gpt-image-2 and Step 4 sheet matches", async () => {
    const starter = await readYaml(path.join(packRoot, "starters", "solo-director-project", "project.config.yaml"));
    const example = await readYaml(path.join(repoRoot, "examples", "官方示例-云上早市", "project.config.yaml"));
    expect((starter.platforms as { image: { default: string } }).image.default).toBe("gpt-image-2");
    expect((example.platforms as { image: { default: string } }).image.default).toBe("gpt-image-2");

    const exampleStep4 = await fs.readFile(
      path.join(repoRoot, "examples", "官方示例-云上早市", "04_关键帧生成", STEP4_PROMPT_SHEET_FILE),
      "utf8"
    );
    expect(exampleStep4).toContain("默认图片平台：GPT Image 2（LibTV）（`gpt-image-2`）");
    expect(exampleStep4).not.toContain("默认图片平台：OpenAI（`openai`）");
  });

  test("U-100: generated-document reference templates align with live renderers", async () => {
    const settingOverview = await fs.readFile(path.join(packRoot, "templates", "02_世界设定", SETTING_OVERVIEW_FILE), "utf8");
    expect(settingOverview).not.toContain("avw:auto:start name=设定总表");
    expect(settingOverview).toContain("| 对象名 | 稳定 ID | 子变体（状态/角度） | 参考标记 | 参考图数 | 打开 |");

    const step4Template = await fs.readFile(path.join(packRoot, "templates", "04_关键帧生成", STEP4_PROMPT_SHEET_FILE), "utf8");
    expect(step4Template).not.toContain("## 中文自检");
    expect(step4Template).toContain("#### 关键帧预览");

    const step5Template = await fs.readFile(path.join(packRoot, "templates", "05_视频生成", STEP5_PROMPT_SHEET_FILE), "utf8");
    expect(step5Template).not.toContain("#### 自检");
    expect(step5Template).toContain("#### 镜头视频预览");

    const edlTemplate = await fs.readFile(path.join(packRoot, "templates", "06_执行计划", STEP6_EDL_FILE), "utf8");
    const emptyEdl = renderJianyingEdlMarkdown([]);
    expect(edlTemplate).toContain("# 剪映后期剪辑清单（EDL）");
    expect(emptyEdl).toContain("# 剪映后期剪辑清单（EDL）");
    expect(edlTemplate).toContain("| 观看顺序 | 场 | 镜头 | 类别 | 后期处理说明 | 来源 |");
  });

  test("U-101: all 9 dual-layer skills maintain required headings, D65 ticket flow, and zero legacy drift", async () => {
    const requiredHeadings = [
      "## 适用场景 / Use When",
      "## 触发条件 / Trigger Conditions",
      "## 不适用场景 / Do Not Use When",
      "## 输入",
      "## 输出",
      "## 核心规则",
      "## 与总规范的关系 / 规则来源"
    ];

    for (const skillName of CORE_AGENT_SKILL_NAMES) {
      const runtimePath = path.join(packRoot, "skills", skillName, "SKILL.md");
      const longformPath = path.join(packRoot, "skills-longform", `${skillName}.md`);
      const runtime = await fs.readFile(runtimePath, "utf8");
      const longform = await fs.readFile(longformPath, "utf8");

      // Runtime SKILL.md frontmatter + mandatory headings
      expect(runtime).toMatch(new RegExp(`^---\\r?\\nname: ${skillName}\\r?\\ndescription: .+\\r?\\n---`, "u"));
      for (const heading of requiredHeadings) {
        expect(runtime, `${skillName}/SKILL.md missing ${heading}`).toContain(heading);
        expect(longform, `${skillName}.md missing ${heading}`).toContain(heading);
      }

      // D65 structured review-annotation handover across all 18 files
      for (const [label, text] of [
        [`${skillName}/SKILL.md`, runtime],
        [`${skillName}.md`, longform]
      ] as const) {
        expect(text, `${label} missing D65 review annotations CLI`).toContain("review annotations");
        expect(text, `${label} missing D65 list_open_annotations MCP`).toContain("list_open_annotations");
        expect(text, `${label} missing D65 review/annotations resource`).toContain("review/annotations");
        expect(text, `${label} missing D65 --resolves`).toContain("--resolves");

        // Zero legacy workflow.yaml variable names or pre-D64 anchor doc drift
        for (const legacy of ["planning_dir", "setting_dir", "image_prompt_dir", "production_dir", "锚点参考图文档"]) {
          expect(text, `${label} still contains legacy ${legacy}`).not.toContain(legacy);
        }
      }
    }

    // Specific drift guards
    const pubRuntime = await fs.readFile(path.join(packRoot, "skills", "film-publisher", "SKILL.md"), "utf8");
    const pubLongform = await fs.readFile(path.join(packRoot, "skills-longform", "film-publisher.md"), "utf8");
    for (const text of [pubRuntime, pubLongform]) {
      expect(text).not.toContain("话题标签 / 关键词（每平台）");
      expect(text).not.toContain("封面文案（每平台）");
      expect(text).not.toContain("标题 + 描述 + 关键词");
    }

    const vidRuntime = await fs.readFile(path.join(packRoot, "skills", "film-video-prompter", "SKILL.md"), "utf8");
    const vidLongform = await fs.readFile(path.join(packRoot, "skills-longform", "film-video-prompter.md"), "utf8");
    expect(vidRuntime).not.toContain("`自检`");
    expect(vidLongform).not.toContain("`自检`");
    expect(vidLongform).toContain("@xx道具图");
    expect(vidLongform).toContain("@xx风格图");
    expect(vidLongform).toContain("@xx衔接帧");

    const imgRuntime = await fs.readFile(path.join(packRoot, "skills", "film-image-prompter", "SKILL.md"), "utf8");
    expect(imgRuntime).toContain("≥180 字");
    expect(imgRuntime).toContain("风格方向不写死");

    const planRuntime = await fs.readFile(path.join(packRoot, "skills", "film-planner", "SKILL.md"), "utf8");
    const planLongform = await fs.readFile(path.join(packRoot, "skills-longform", "film-planner.md"), "utf8");
    expect(planRuntime).toContain("[@显示名](ref:实体编号)");
    expect(planLongform).toContain("[@显示名](ref:实体编号)");
    expect(planLongform).toContain("P1 决策");
    expect(planLongform).toContain("D10");

    const sbLongform = await fs.readFile(path.join(packRoot, "skills-longform", "film-storyboarder.md"), "utf8");
    expect(sbLongform).not.toContain("一组 15 秒镜头");
    expect(sbLongform).not.toContain("镜头组说明必须记录");
    expect(sbLongform).toContain("镜头组总览");
  });
});
