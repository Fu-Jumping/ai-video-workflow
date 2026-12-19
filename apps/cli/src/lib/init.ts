import fs from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTENT_FORMAT_VERSION,
  CONTENT_ROOT_DIRECTORY,
  CONTENT_SHOT_OVERVIEW_FILE,
  CONTENT_STORYBOARD_OVERVIEW_FILE,
  DECISION_LOG_FILE,
  DEFAULT_ASPECT_RATIO,
  DEFAULT_FPS,
  DEFAULT_LIBTV_CONCURRENCY,
  DEFAULT_LIBTV_IMAGE_MODEL,
  DEFAULT_LIBTV_VIDEO_MODEL,
  DEFAULT_MIN_APP_VERSION,
  DEFAULT_PACK,
  DEFAULT_VIDEO_PLATFORM,
  DEFAULT_WORKFLOW_PROFILE,
  PROJECT_FORMAT_VERSION,
  SCRIPT_FILE,
  STEP0_FILES,
  STEP6_EDL_FILE,
  STEP6_FILES,
  STEP6_PACKAGING_DIR,
  STEP7_FILES,
  STEP_DIR_BY_NUMBER,
  STORY_KERNEL_FILE,
  TRANSITION_FRAMES_DIR,
  activeStepDirs
} from "./constants.js";
import { assembleContentTree } from "./content-assemble.js";
import { CliUserError } from "./cli-errors.js";
import { copyDirectory } from "./fs-utils.js";
import {
  mediaProjectDirectories,
  mediaRecordGuideFileName,
  mediaRecordsDirectory,
  workRecordGuideFileName,
  workRecordHandoverDirectory,
  workRecordHandoverTemplateFileName,
  workRecordProposalTemplateFileName,
  workRecordsDirectory
} from "./media-records.js";
import { validateSafeDirectoryName } from "./name-validation.js";
import { packRootExists, resolvePackRoot, resolveRepoRoot, validatePackName } from "./paths.js";
import { readProjectConfig } from "./project-config.js";
import { assertCanInitializeProject } from "./project-root.js";
import { initOrReadReviewBaseline } from "./review-queue.js";
import { sharedAgentDocsReadmePath } from "./agent-workspace.js";
import { syncProject } from "./sync.js";
import type { CreateProjectOptions, KeyframeMode, ProjectConfig, StartFromMode, WorkflowProfile } from "./types.js";
import { stringifyYaml } from "./yaml.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const FREE_DRAW_SANDBOX_FILE = "01_自由抽卡沙盒.md";

export interface ExtendedCreateProjectOptions extends CreateProjectOptions {
  profile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  aspectRatio?: string;
}

function normalizeStartFrom(startFrom: StartFromMode | undefined): StartFromMode {
  return startFrom ?? "research";
}

// Pack templates are authoritative over the starter skeleton: write them even if the starter
// already provided the same file, so a custom pack can override individual templates.
async function writeSeededFile(filePath: string, content: string): Promise<void> {
  await fs.ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content, "utf8");
}

async function readPackTemplate(repoRoot: string, pack: string, templateRelPath: string): Promise<string> {
  const customPath = path.join(resolvePackRoot(repoRoot, pack), "templates", templateRelPath);
  if (await fs.pathExists(customPath)) {
    return fs.readFile(customPath, "utf8");
  }
  // A partial custom pack may override only some templates; fall back to the official pack for
  // anything it does not provide so a custom-pack project still seeds a working skeleton.
  const officialPath = path.join(resolvePackRoot(repoRoot, DEFAULT_PACK), "templates", templateRelPath);
  return fs.readFile(officialPath, "utf8");
}

async function seedProjectDirectories(
  repoRoot: string,
  projectRoot: string,
  startFrom: StartFromMode,
  pack: string,
  profile: WorkflowProfile = DEFAULT_WORKFLOW_PROFILE
): Promise<void> {
  const config: ProjectConfig = {
    pack: "official-ai-video",
    ide: "codex",
    platforms: {
      image: { default: "openai" },
      video: { default: DEFAULT_VIDEO_PLATFORM }
    },
    workflow: {
      research_step: {
        enabled: startFrom === "research"
      },
      enhanced_flow: {
        enabled: true
      },
      profile
    }
  };
  for (const dir of activeStepDirs(config)) {
    await fs.ensureDir(path.join(projectRoot, dir));
  }
  // 素材记录与产出目录（B1）：先建最小目录集，稳定身份规则写在说明文件里。
  for (const dir of mediaProjectDirectories) {
    await fs.ensureDir(path.join(projectRoot, dir));
  }
  await fs.ensureDir(path.join(projectRoot, TRANSITION_FRAMES_DIR));
  await fs.ensureDir(path.join(projectRoot, STEP6_PACKAGING_DIR));
  await writeSeededFile(
    path.join(projectRoot, mediaRecordsDirectory, mediaRecordGuideFileName),
    await readPackTemplate(repoRoot, pack, path.join(mediaRecordsDirectory, mediaRecordGuideFileName))
  );
  // 工作记录（C4／C6）：说明、修改提案模板与交接模板随项目一起播种。提案模板放在
  // 「修改提案/」而不是「待确认/」：放进待确认会被误当成一份真的待确认提案。
  // 敏捷模式（workflow.profile: agile）不强制预置重型 SHA-256 修改提案模板，按需创建即可。
  const workRecordSeeds = [
    {
      templatePath: path.join(workRecordsDirectory, workRecordGuideFileName),
      targetPath: path.join(workRecordsDirectory, workRecordGuideFileName)
    },
    ...(profile === "agile"
      ? []
      : [
          {
            templatePath: path.join(workRecordsDirectory, "修改提案", workRecordProposalTemplateFileName),
            targetPath: path.join(workRecordsDirectory, "修改提案", workRecordProposalTemplateFileName)
          }
        ]),
    {
      templatePath: path.join(workRecordHandoverDirectory, workRecordHandoverTemplateFileName),
      targetPath: path.join(workRecordHandoverDirectory, workRecordHandoverTemplateFileName)
    }
  ];
  for (const seed of workRecordSeeds) {
    await writeSeededFile(path.join(projectRoot, seed.targetPath), await readPackTemplate(repoRoot, pack, seed.templatePath));
  }
  // 03 只留内容树索引（规范 §9.3.2）：新建项目一律声明 formatVersion 与 content.format_version，
  // 镜头组描述的唯一来源是 内容/场-XXX/镜头组-XXX/00_镜头组总览.md，不在 03 下留空组目录。
  for (const step of [4, 5]) {
    await fs.ensureDir(path.join(projectRoot, STEP_DIR_BY_NUMBER[step], "镜头组-001"));
  }
  // Step 2 世界设定 templates are seeded directly: the character/scene/prop setting files are the
  // deliverables themselves, filled in place rather than copied per shot.
  for (const file of ["角色设定.md", "场景设定.md", "道具清单.md"]) {
    await writeSeededFile(
      path.join(projectRoot, STEP_DIR_BY_NUMBER[2], file),
      await readPackTemplate(repoRoot, pack, path.join("02_世界设定", file))
    );
  }
  // Step 4/5 templates are seeded inside the first shot group as ready-to-copy references for
  // each per-shot prompt file. Both templates satisfy the Step 4/5 contracts, so a freshly
  // initialized project still passes `verify`.
  await writeSeededFile(
    path.join(projectRoot, STEP_DIR_BY_NUMBER[4], "镜头组-001", "图片提示词.md"),
    await readPackTemplate(repoRoot, pack, path.join("04_图片提示词", "图片提示词.md"))
  );
  await writeSeededFile(
    path.join(projectRoot, STEP_DIR_BY_NUMBER[5], "镜头组-001", "视频提示词.md"),
    await readPackTemplate(repoRoot, pack, path.join("05_视频提示词", "视频提示词.md"))
  );
  // 内容树（C0）：新项目声明 content.format_version，所以必须自带「内容/」骨架，
  // 否则一建出来就是「声明了新格式却没有内容树」。只播种两张总表：空项目本来没有场／
  // 镜头组／镜头，场与组目录由创作过程按需建立（内容树校验不会因空树报错）。
  for (const file of [CONTENT_SHOT_OVERVIEW_FILE, CONTENT_STORYBOARD_OVERVIEW_FILE]) {
    await writeSeededFile(
      path.join(projectRoot, CONTENT_ROOT_DIRECTORY, file),
      await readPackTemplate(repoRoot, pack, path.join(CONTENT_ROOT_DIRECTORY, file))
    );
  }
  if (startFrom === "research") {
    for (const file of STEP0_FILES) {
      await writeSeededFile(
        path.join(projectRoot, "00_前期研究", file),
        await readPackTemplate(repoRoot, pack, path.join("00_前期研究", file))
      );
    }
  }
  await writeSeededFile(
    path.join(projectRoot, "01_概念策划", STORY_KERNEL_FILE),
    await readPackTemplate(repoRoot, pack, path.join("01_概念策划", STORY_KERNEL_FILE))
  );
  // 自由抽卡对比沙盒（支持 Step 1 发散草稿对比与导演镜头灵感备忘）。
  await writeSeededFile(
    path.join(projectRoot, "01_概念策划", FREE_DRAW_SANDBOX_FILE),
    await readPackTemplate(repoRoot, pack, path.join("01_概念策划", FREE_DRAW_SANDBOX_FILE))
  );
  // 按场完整剧本（C0.2 / D-487=A）：与故事内核同段播种，新建项目自带正式剧情源。
  await writeSeededFile(
    path.join(projectRoot, "01_概念策划", SCRIPT_FILE),
    await readPackTemplate(repoRoot, pack, path.join("01_概念策划", SCRIPT_FILE))
  );
  // 决策记录（Issue #3）：动笔前访谈的答复事实源，与故事内核同段播种。
  await writeSeededFile(
    path.join(projectRoot, "01_概念策划", DECISION_LOG_FILE),
    await readPackTemplate(repoRoot, pack, path.join("01_概念策划", DECISION_LOG_FILE))
  );
  // 03_剪映后期剪辑清单.md 由随后的 assembleContentTree 独占生成并附带校验哈希，静态播种必须跳过它。
  for (const file of STEP6_FILES.filter((item) => (item as string) !== STEP6_EDL_FILE)) {
    await writeSeededFile(
      path.join(projectRoot, "06_执行计划", file),
      await readPackTemplate(repoRoot, pack, path.join("06_执行计划", file))
    );
  }
  for (const file of STEP7_FILES) {
    await writeSeededFile(
      path.join(projectRoot, "07_发布物料", file),
      await readPackTemplate(repoRoot, pack, path.join("07_发布物料", file))
    );
  }
}

async function writeProjectConfig(projectRoot: string, options: ExtendedCreateProjectOptions): Promise<void> {
  const startFrom = normalizeStartFrom(options.startFrom);
  const config: ProjectConfig = {
    formatVersion: PROJECT_FORMAT_VERSION,
    minAppVersion: DEFAULT_MIN_APP_VERSION,
    ...(options.projectName?.trim() ? { projectName: options.projectName.trim() } : {}),
    pack: options.pack,
    ide: options.ide,
    aspect_ratio: options.aspectRatio ?? DEFAULT_ASPECT_RATIO,
    fps: DEFAULT_FPS,
    platforms: {
      image: { default: options.imagePlatform },
      video: { default: options.videoPlatform }
    },
    workflow: {
      research_step: {
        enabled: startFrom === "research"
      },
      enhanced_flow: {
        enabled: true
      },
      ...(options.keyframeMode ? { keyframe_mode: options.keyframeMode } : {}),
      ...(options.profile ? { profile: options.profile } : {})
    },
    content: {
      format_version: CONTENT_FORMAT_VERSION
    },
    libtv: {
      image_model: DEFAULT_LIBTV_IMAGE_MODEL,
      video_model: DEFAULT_LIBTV_VIDEO_MODEL,
      concurrency: DEFAULT_LIBTV_CONCURRENCY
    }
  };
  await fs.writeFile(path.join(projectRoot, "project.config.yaml"), stringifyYaml(config), "utf8");
}

async function seedStarterFiles(repoRoot: string, projectRoot: string, pack: string): Promise<void> {
  const customStarter = path.join(resolvePackRoot(repoRoot, pack), "starters", "solo-director-project");
  const starterRoot = (await fs.pathExists(customStarter))
    ? customStarter
    : path.join(resolvePackRoot(repoRoot, DEFAULT_PACK), "starters", "solo-director-project");
  await copyDirectory(starterRoot, projectRoot);
}

function renderProjectReadme(projectName: string, ide: string, startFrom: StartFromMode): string {
  const startPath = startFrom === "research" ? "00_前期研究/00_研究总览.md" : "01_概念策划/故事内核.md";
  const startLabel = startFrom === "research" ? "前期研究与资料整理" : "创作策划";
  return [
    `# ${projectName}`,
    "",
    "这是一个由 `ai-video-workflow` 生成的 AI 视频创作项目，不是 `ai-video-workflow` 工具仓库本身。",
    "",
    "## 从这里开始",
    "",
    "1. 请在你的 AI 智能体中打开这个项目目录。",
    `2. 让智能体先读取 \`AGENTS.md\` 和 \`${sharedAgentDocsReadmePath}\`。`,
    `3. 从 \`${startPath}\` 开始补全${startLabel}；进入 Step 1 时先做决策访谈，答复记入 \`01_概念策划/${DECISION_LOG_FILE}\`，P0 决策确认后再动笔。`,
    startFrom === "research" ? "4. 以步骤零到步骤七的源文件作为事实源。" : "4. 以步骤一到步骤七的源文件作为事实源。",
    `5. 按场完整剧情写在 \`01_概念策划/${SCRIPT_FILE}\`。`,
    "",
    "## 提示词模板与执行文件",
    "",
    "`04_图片提示词/镜头组-001/图片提示词.md` 与 `05_视频提示词/镜头组-001/视频提示词.md` 只是初始化时的参考模板，不是执行文件；每个镜头的执行文件由 `content assemble` 按「场-XXX/<组>/镜头」两级目录生成，过程媒体就近落在对应步骤的 `_媒体/` 下。",
    "",
    "## 常用命令",
    "",
    "```powershell",
    `ai-video-workflow verify --project . --ide ${ide}`,
    "ai-video-workflow export-obsidian --project . --in-project-view",
    "ai-video-workflow verify-obsidian --project . --in-project-view",
    "```",
    "",
    "## Obsidian 边界",
    "",
    "如果使用 Obsidian，请把 `_views/obsidian/` 作为 vault 打开。不要把这个项目根目录本身当作 Obsidian vault。",
    "",
    "外部 vault 模式仍可使用：`ai-video-workflow export-obsidian --project . --out <vault-path>`。",
    ""
  ].join("\n");
}

export function renderInitNextSteps({
  projectName,
  projectRoot,
  ide,
  startFrom = "research"
}: {
  projectName: string;
  projectRoot: string;
  ide: string;
  startFrom?: StartFromMode;
}): string {
  const quotedProjectRoot = projectRoot.includes(" ") ? `"${projectRoot}"` : projectRoot;
  const startPath = startFrom === "research" ? "00_前期研究/00_研究总览.md" : "01_概念策划/故事内核.md";
  return [
    `已创建项目：${projectName}（目标目录：${projectRoot}）`,
    `项目路径：${projectRoot}`,
    "",
    "请在智能体中打开这个目录：",
    projectRoot,
    "",
    "可以复制给智能体的第一句话：",
    `我想继续处理这个 ai-video-workflow 创作项目。请先读取 AGENTS.md 和 ${sharedAgentDocsReadmePath}，然后带我从 ${startPath} 开始。进入创作前先和我完成决策访谈：逐组提问、把答复记入 01_概念策划/${DECISION_LOG_FILE}，P0 决策确认后再写故事内核。不要把 _views/obsidian 或 IDE 运行镜像当作源文件。`,
    "",
    `按场完整剧情写在 \`01_概念策划/${SCRIPT_FILE}\`。`,
    "",
    `进入 Step 1 时先完成决策访谈（\`01_概念策划/${DECISION_LOG_FILE}\`），P0 决策确认后再动笔写故事内核。`,
    "",
    "校验项目：",
    `ai-video-workflow verify --project ${quotedProjectRoot} --ide ${ide}`,
    "",
    "素材记录（执行阶段的当前状态都看这里）：",
    `${mediaRecordsDirectory}/${mediaRecordGuideFileName}`,
    "",
    "可选的 Obsidian 观看层：",
    `ai-video-workflow export-obsidian --project ${quotedProjectRoot} --in-project-view`,
    `ai-video-workflow verify-obsidian --project ${quotedProjectRoot} --in-project-view`
  ].join("\n");
}

export async function createProject(options: ExtendedCreateProjectOptions): Promise<string> {
  const startFrom = normalizeStartFrom(options.startFrom);
  const profile = options.profile ?? DEFAULT_WORKFLOW_PROFILE;
  const projectName = validateSafeDirectoryName(options.projectName, "Project name");
  const packName = validatePackName(options.pack);
  const resolvedTargetRoot = path.resolve(options.targetRoot);
  const projectRoot = await assertCanInitializeProject(resolvedTargetRoot, projectName, options.force === true);
  const repoRoot = resolveRepoRoot(moduleDir);
  if (!packRootExists(repoRoot, packName)) {
    throw new CliUserError(`Pack not found: ${packName} (expected at ${resolvePackRoot(repoRoot, packName)}).`);
  }
  const targetRootExisted = await fs.pathExists(resolvedTargetRoot);
  await fs.ensureDir(resolvedTargetRoot);
  const stagingRoot = await fs.mkdtemp(path.join(resolvedTargetRoot, ".avw-init-"));
  const stagedProjectRoot = path.join(stagingRoot, projectName);

  try {
    await fs.ensureDir(stagedProjectRoot);
    await seedStarterFiles(repoRoot, stagedProjectRoot, packName);
    await seedProjectDirectories(repoRoot, stagedProjectRoot, startFrom, packName, profile);
    await writeProjectConfig(stagedProjectRoot, { ...options, pack: packName });
    // 内容树骨架播种完之后立刻整理一次：把两张总表的自动区块刷成当前数据，并生成
    // 03_分镜脚本/00_内容树索引.md。整理结果确定，空项目整理出来就是一份合法骨架。
    await assembleContentTree(stagedProjectRoot, { force: true, skipBackup: true });
    await fs.writeFile(path.join(stagedProjectRoot, "README.md"), renderProjectReadme(projectName, options.ide, startFrom), "utf8");
    await syncProject({
      repoRoot,
      projectRoot: stagedProjectRoot,
      ide: options.ide,
      pack: packName
    });

    const { config, issues } = await readProjectConfig(stagedProjectRoot);
    if (!config || issues.length > 0) {
      throw new CliUserError(issues[0]?.message ?? "Initialized project configuration failed validation.");
    }
    await initOrReadReviewBaseline(stagedProjectRoot);

    if (!(await fs.pathExists(projectRoot))) {
      await fs.rename(stagedProjectRoot, projectRoot);
    } else {
      const existingEntries = await fs.readdir(projectRoot);
      if (existingEntries.length === 0) {
        await fs.rmdir(projectRoot);
        await fs.rename(stagedProjectRoot, projectRoot);
      } else {
        await fs.copy(stagedProjectRoot, projectRoot, { overwrite: true });
      }
    }
    return projectRoot;
  } catch (error) {
    if (!targetRootExisted) {
      await fs.remove(stagingRoot).catch(() => undefined);
      const remaining = await fs.readdir(resolvedTargetRoot).catch(() => ["keep"]);
      if (remaining.length === 0) {
        await fs.rmdir(resolvedTargetRoot).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    await fs.remove(stagingRoot).catch(() => undefined);
  }
}
