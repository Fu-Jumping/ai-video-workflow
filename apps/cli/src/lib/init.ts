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
  STORY_KERNEL_FILE,
  TRANSITION_FRAMES_DIR,
  activeStepDirs
} from "./constants.js";
import { assembleContentTree } from "./content-assemble.js";
import { CliUserError } from "./cli-errors.js";
import { copyDirectory, copyFileAtomic } from "./fs-utils.js";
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
import {
  EXTRA_HOST_POINTER_SPECS,
  MANAGED_HOST_POINTER_MARKER,
  sharedAgentDocsDir,
  sharedAgentDocsReadmePath
} from "./agent-workspace.js";
import { ensureProjectGitignore, syncProject } from "./sync.js";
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
  // Step 2 按 02_世界设定/{角色,场景,道具,风格}/<实体名>/ 分目录存放（由 mediaProjectDirectories 创建），
  // 不再预置平铺模板；Step 4/5 发片提示词总单与 Step 2 设定总表由随后的 assembleContentTree 生成。
  // 内容树（C0）：新项目声明 content.format_version，所以必须自带「03_分镜与镜头/」骨架，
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
    "这是一个由 `cranefilm` 生成的 AI 视频创作项目，不是 `cranefilm` 工具仓库本身。",
    "",
    "## 从这里开始",
    "",
    "1. 请在你的 AI 智能体中打开这个项目目录。",
    `2. 让智能体先读取 \`AGENTS.md\` 和 \`${sharedAgentDocsReadmePath}\`。`,
    `3. 从 \`${startPath}\` 开始补全${startLabel}；进入 Step 1 时先做决策访谈，答复记入 \`01_概念策划/${DECISION_LOG_FILE}\`，P0 决策确认后再动笔。`,
    startFrom === "research" ? "4. 以步骤零到步骤七的源文件作为事实源。" : "4. 以步骤一到步骤七的源文件作为事实源。",
    `5. 按场完整剧情写在 \`01_概念策划/${SCRIPT_FILE}\`。`,
    "",
    "## 目录结构与发片总单",
    "",
    "- `02_世界设定/` 按 `角色/`、`场景/`、`道具/`、`风格/` 分目录存放单实体设定卡与参考图；`02_世界设定/00_设定总表.md` 由 `content assemble` 自动生成。",
    "- `03_分镜与镜头/` 按「场-XXX/镜头组-XXX/镜头-NNN」存放唯一权威正文与两张总表（`00_镜头总表.md`、`01_分镜总表.md`）。",
    "- `04_关键帧生成/` 与 `05_视频生成/` 按「场-XXX/镜头组-XXX/镜头-NNN」就近存放生成的关键帧图片与镜头视频（衔接帧在 `05_视频生成/_衔接帧/`）；`04_关键帧生成/00_图片发片提示词总单.md` 与 `05_视频生成/00_视频发片提示词总单.md` 由 `content assemble` 自动生成。",
    "",
    "## 常用命令",
    "",
    "```powershell",
    "cranefilm content assemble --project .",
    `cranefilm verify --project . --ide ${ide}`,
    "cranefilm review push --project . --title \"<标题>\" --summary \"<摘要>\"",
    "cranefilm media ingest --project . --target <对象或镜头> --file <文件路径>",
    "cranefilm export-obsidian --project . --in-project-view",
    "cranefilm verify-obsidian --project . --in-project-view",
    "```",
    "",
    "## Obsidian 边界",
    "",
    "如果使用 Obsidian，请把 `_views/obsidian/` 作为 vault 打开。不要把这个项目根目录本身当作 Obsidian vault。",
    "",
    "外部 vault 模式仍可使用：`cranefilm export-obsidian --project . --out <vault-path>`。",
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
    `我想继续处理这个 cranefilm 创作项目。请先读取 AGENTS.md 和 ${sharedAgentDocsReadmePath}，然后带我从 ${startPath} 开始。进入创作前先和我完成决策访谈：逐组提问、把答复记入 01_概念策划/${DECISION_LOG_FILE}，P0 决策确认后再写故事内核。不要把 _views/obsidian 或 IDE 运行镜像当作源文件。`,
    "",
    `按场完整剧情写在 \`01_概念策划/${SCRIPT_FILE}\`。`,
    "",
    `进入 Step 1 时先完成决策访谈（\`01_概念策划/${DECISION_LOG_FILE}\`），P0 决策确认后再动笔写故事内核。`,
    "",
    "组装、校验与集中推审：",
    `cranefilm content assemble --project ${quotedProjectRoot}`,
    `cranefilm verify --project ${quotedProjectRoot} --ide ${ide}`,
    `cranefilm review push --project ${quotedProjectRoot} --title "<标题>" --summary "<摘要>"`,
    "",
    "素材记录与外部素材收编（执行阶段的当前状态都看这里）：",
    `${mediaRecordsDirectory}/${mediaRecordGuideFileName}`,
    `cranefilm media ingest --project ${quotedProjectRoot} --target <对象或镜头> --file <文件路径>`,
    "",
    "可选的 Obsidian 观看层：",
    `cranefilm export-obsidian --project ${quotedProjectRoot} --in-project-view`,
    `cranefilm verify-obsidian --project ${quotedProjectRoot} --in-project-view`
  ].join("\n");
}

const RENAME_TRANSIENT_RETRY_DELAYS_MS = [15, 30, 60, 120, 200] as const;

async function renameWithRetry(srcPath: string, destPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(srcPath, destPath);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const isTransient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!isTransient || attempt >= RENAME_TRANSIENT_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, RENAME_TRANSIENT_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

async function moveStagedEntriesIntoEmptyDir(stagedDir: string, targetDir: string): Promise<void> {
  const entries = await fs.readdir(stagedDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcEntry = path.join(stagedDir, entry.name);
    const destEntry = path.join(targetDir, entry.name);
    try {
      await renameWithRetry(srcEntry, destEntry);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EXDEV" && code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        throw error;
      }
      if (entry.isDirectory()) {
        await copyDirectory(srcEntry, destEntry, targetDir);
      } else {
        await copyFileAtomic(srcEntry, destEntry);
      }
      await fs.remove(srcEntry).catch(() => undefined);
    }
  }
}

function normalizeRelForCompare(relPosix: string): string {
  return process.platform === "win32" ? relPosix.toLowerCase() : relPosix;
}

const FORCE_INIT_USER_OWNED_FILES = new Set(
  ["README.md", "AGENTS.md", "CLAUDE.md"].map(normalizeRelForCompare)
);
const FORCE_INIT_EXTRA_HOST_POINTER_SET = new Set(
  EXTRA_HOST_POINTER_SPECS.map((spec) => normalizeRelForCompare(spec.relPath))
);
const FORCE_INIT_SHARED_DOCS_PREFIX = `${normalizeRelForCompare(sharedAgentDocsDir)}/`;

function shouldCopyFileDuringForceInit(projectRoot: string, destPath: string, hasExistingGitignore: boolean): boolean {
  const relPosix = path.relative(projectRoot, destPath).split(path.sep).join("/");
  const normalized = normalizeRelForCompare(relPosix);

  if (normalized === ".gitignore" && hasExistingGitignore) {
    return false;
  }
  if (normalized === ".cranefilm" || normalized.startsWith(".cranefilm/")) {
    return false;
  }

  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(destPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw err;
    }
    return true;
  }

  if (existingStat.isSymbolicLink()) {
    throw new CliUserError(`目标路径包含符号链接，已拒绝覆盖：${destPath}`);
  }
  if (FORCE_INIT_USER_OWNED_FILES.has(normalized) || normalized.startsWith(FORCE_INIT_SHARED_DOCS_PREFIX)) {
    return false;
  }
  if (FORCE_INIT_EXTRA_HOST_POINTER_SET.has(normalized)) {
    if (!existingStat.isFile()) {
      throw new CliUserError(`目标引导文件必须是普通非软链文件：${destPath}`);
    }
    const existingContent = fs.readFileSync(destPath, "utf8");
    const trimmed = existingContent.replace(/^\uFEFF/u, "").trimStart();
    if (!trimmed.startsWith(MANAGED_HOST_POINTER_MARKER)) {
      return false;
    }
  }
  return true;
}

export async function createProject(options: ExtendedCreateProjectOptions): Promise<string> {
  const startFrom = normalizeStartFrom(options.startFrom);
  const profile = options.profile ?? DEFAULT_WORKFLOW_PROFILE;
  const projectName = validateSafeDirectoryName(options.projectName, "Project name");
  if (projectName.trim().length > 120) {
    throw new CliUserError(`Project name must be at most 120 characters (got ${projectName.trim().length}).`);
  }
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
    // 内容树骨架播种完之后立刻整理一次：刷两张总表的自动区块，并生成
    // 02_世界设定/00_设定总表.md、04_关键帧生成/00_图片发片提示词总单.md 与 05_视频生成/00_视频发片提示词总单.md。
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

    const existingTargetStat = await fs.lstat(projectRoot).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!existingTargetStat) {
      await initOrReadReviewBaseline(stagedProjectRoot);
      await renameWithRetry(stagedProjectRoot, projectRoot);
    } else {
      if (existingTargetStat.isSymbolicLink() || !existingTargetStat.isDirectory()) {
        throw new CliUserError(`Project target must be a non-symlink directory: ${projectRoot}`);
      }
      const existingEntries = await fs.readdir(projectRoot);
      if (existingEntries.length === 0) {
        await initOrReadReviewBaseline(stagedProjectRoot);
        await moveStagedEntriesIntoEmptyDir(stagedProjectRoot, projectRoot);
      } else {
        const existingGitignorePath = path.join(projectRoot, ".gitignore");
        const existingGitignoreStat = await fs.lstat(existingGitignorePath).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
          throw err;
        });
        if (existingGitignoreStat && (existingGitignoreStat.isSymbolicLink() || !existingGitignoreStat.isFile())) {
          throw new CliUserError(`.gitignore must be a regular non-symlink file: ${existingGitignorePath}`);
        }
        const hasExistingGitignore = existingGitignoreStat !== null;
        await copyDirectory(stagedProjectRoot, projectRoot, projectRoot, {
          shouldCopyFile: (_srcPath, destPath) =>
            shouldCopyFileDuringForceInit(projectRoot, destPath, hasExistingGitignore)
        });
        if (hasExistingGitignore) {
          await ensureProjectGitignore(projectRoot);
        }
        await initOrReadReviewBaseline(projectRoot);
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
