// 打开项目：路径入参、只读校验与内容树格式校验。
// 硬约束：首次打开对项目目录零写入。本模块全链路只调用读取类 API（access/readdir/stat/readFile），
// 所依赖的 CLI lib 入口（readProjectConfig / resolveContentMode / readWorkflowProjectConfig）也均为纯读取。
// 所有坏输入折叠为结构化 ProjectOpenError（错误码 + 人类可读提示），绝不写入任何文件或目录。
import { access, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  CONTENT_FORMAT_VERSION,
  PROJECT_FORMAT_VERSION,
  STEP_DIR_BY_NUMBER,
} from "ai-video-workflow/lib/constants";
import { contentFormatVersion, projectFormatVersion, readProjectConfig } from "ai-video-workflow/lib/project-config";
import { readWorkflowProjectConfig } from "ai-video-workflow/lib/project-root";
import { resolveContentMode } from "ai-video-workflow/lib/content-tree";
import type { ContentMode, ProjectConfig, VerificationIssue } from "ai-video-workflow/lib/types";
import { resolveDesktopVersion } from "../settings/about-and-update.js";

/** 打开失败的错误码。 */
export type ProjectOpenErrorCode =
  /** 路径不存在，或存在但不是文件夹。 */
  | "project-not-found"
  /** 文件夹存在且完全为空，可引导一键新建项目。 */
  | "empty-directory"
  /** 目录里有普通文件但没有项目配置，不是创作项目。 */
  | "not-a-project"
  /** 历史遗留或不完整项目目录（缺主配置或必要步骤目录、或声明低于受支持版本）。 */
  | "legacy-or-incomplete-project"
  /** 项目由更新版本软件创建（格式或最低应用版本高于当前支持上限）。 */
  | "newer-version-project"
  /** 主配置存在但格式损坏、语法无效或缺失必要字段。 */
  | "invalid-project-config"
  /** 旧兼容错误码占位（保留类型联合供下游收窄）。 */
  | "unsupported-content-format"
  /** 旧兼容错误码占位（缺失步骤目录归入 legacy-or-incomplete-project）。 */
  | "step-directory-missing"
  /** 读取过程中的其他意外失败。 */
  | "project-read-failed";

/** 打开项目失败的结构化错误：错误码 + 人能处理的信息 + 可选的操作提示。 */
export class ProjectOpenError extends Error {
  readonly code: ProjectOpenErrorCode;
  readonly hint?: string;

  constructor(code: ProjectOpenErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "ProjectOpenError";
    this.code = code;
    this.hint = hint;
  }
}

/** async 版路径存在性判断（node:fs 读取 API，零写入）。 */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** 打开成功后的项目元信息（轻量；完整聚合快照见 read-model.ts）。 */
export interface OpenProjectResult {
  projectRoot: string;
  projectName: string;
  config: ProjectConfig;
  mode: ContentMode;
  formatVersion: number | null;
  contentRootExists: boolean;
  issues: VerificationIssue[];
}

const PROJECT_TRACE_NAMES = new Set<string>([
  "内容",
  "03_分镜脚本",
  "04_图片提示词",
  "05_视频提示词",
  ...Object.values(STEP_DIR_BY_NUMBER),
  "工作记录",
  "素材记录",
  "桌面智能体",
  ".avw",
  "project.yaml",
]);

function classifyVersionMismatch(message: string): "newer-version-project" | "legacy-or-incomplete-project" {
  const formatMatch = message.match(/formatVersion\s*=\s*(\d+)/u);
  if (formatMatch !== null) {
    return Number(formatMatch[1]) > PROJECT_FORMAT_VERSION
      ? "newer-version-project"
      : "legacy-or-incomplete-project";
  }
  const contentMatch = message.match(/格式版本\s*(\d+)/u);
  if (contentMatch !== null) {
    return Number(contentMatch[1]) > CONTENT_FORMAT_VERSION
      ? "newer-version-project"
      : "legacy-or-incomplete-project";
  }
  if (message.includes("至少 v") || message.includes("minAppVersion")) {
    return "newer-version-project";
  }
  return "legacy-or-incomplete-project";
}

function foldCliUserError(error: unknown): ProjectOpenError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("missing Step directory")) {
    return new ProjectOpenError(
      "legacy-or-incomplete-project",
      "这个项目文件夹缺少必需的步骤目录，属于未建全或老版本遗留结构。",
      "请确认选择了正确的项目根目录；如果它是早期留下的目录，建议新建项目后再导入素材与文字。",
    );
  }
  return new ProjectOpenError("project-read-failed", `读取项目时遇到问题：${message}`);
}

/**
 * 打开创作项目（100% 纯只读，零写入）：
 * 区分路径不存在、空文件夹、非项目文件夹、老版本/不完整项目、更新版本项目与主配置损坏。
 */
export async function openProject(inputPath: string): Promise<OpenProjectResult> {
  const projectRoot = path.resolve(inputPath);

  let rootStat;
  try {
    rootStat = await stat(projectRoot);
  } catch {
    throw new ProjectOpenError(
      "project-not-found",
      `找不到这个文件夹：${projectRoot}`,
      "请检查文件夹是否被移动或改名，然后重新选择项目文件夹。",
    );
  }
  if (!rootStat.isDirectory()) {
    throw new ProjectOpenError(
      "project-not-found",
      `所选路径不是文件夹：${projectRoot}`,
      "请选择创作项目的根文件夹，不要选择单个文件。",
    );
  }

  const configPath = path.join(projectRoot, "project.config.yaml");
  if (!(await pathExists(configPath))) {
    const entries = await readdir(projectRoot).catch(() => null);
    if (entries !== null && entries.length === 0) {
      throw new ProjectOpenError(
        "empty-directory",
        `这是一个空文件夹：${projectRoot}`,
        "这个文件夹里还没有任何内容，可以直接在这里新建创作项目，或改选已有项目。",
      );
    }
    if (entries !== null && entries.some((name) => PROJECT_TRACE_NAMES.has(name))) {
      throw new ProjectOpenError(
        "legacy-or-incomplete-project",
        `这个文件夹像是老版本留下的目录或尚未初始化完整的项目：${projectRoot}`,
        "它缺少当前版本的主配置文件。建议另选空文件夹新建项目，再把已有文稿整理迁移进来。",
      );
    }
    throw new ProjectOpenError(
      "not-a-project",
      `这个文件夹里没有识别到创作项目：${projectRoot}`,
      "它看起来是普通文件夹。请改选真正的创作项目根文件夹，或另选一个空文件夹新建项目。",
    );
  }

  const currentAppVersion = resolveDesktopVersion(process.env.AVW_APP_VERSION);
  const { config, issues: configIssues } = await readProjectConfig(projectRoot, currentAppVersion);
  if (config === null) {
    const first = configIssues[0];
    if (first?.code === "unsupported-content-format") {
      const classified = classifyVersionMismatch(first.message);
      if (classified === "newer-version-project") {
        throw new ProjectOpenError(
          "newer-version-project",
          "这个项目由更高版本的软件创建，当前版本无法安全打开，已只读拦截以免损坏数据。",
          "请将桌面应用更新到最新版本后再打开此项目。",
        );
      }
      throw new ProjectOpenError(
        "legacy-or-incomplete-project",
        "这个项目缺少受支持的版本信息或属于早期旧格式目录，当前版本已只读拦截未作任何修改。",
        "建议新建一个规范项目并把文字资料整理导入，避免旧格式破坏原有文件。",
      );
    }
    const isBadYaml = first?.code === "invalid-project-config-yaml";
    throw new ProjectOpenError(
      "invalid-project-config",
      "项目主配置文件已损坏或关键内容不合法，无法读取项目结构。",
      isBadYaml
        ? "请检查并修复主配置文件里的格式语法，或从备份恢复后再重新打开。"
        : "主配置文件缺少必需项或格式错误，请核对后重试，或新建项目导入现有文稿。",
    );
  }

  if (projectFormatVersion(config) === null && (await pathExists(path.join(projectRoot, "桌面智能体")))) {
    throw new ProjectOpenError(
      "legacy-or-incomplete-project",
      "检测到早期 V5 项目结构（包含「桌面智能体/」目录且缺少当前版本 formatVersion 声明），当前版本已只读拦截以免产生双目录分裂。",
      "请先备份并迁移「桌面智能体/」中的历史顺序表、任务与审核记录，或新建 V6 规范项目后再导入文稿；当前未对原目录做任何写入。",
    );
  }

  try {
    await readWorkflowProjectConfig(projectRoot, currentAppVersion);
  } catch (error: unknown) {
    throw foldCliUserError(error);
  }

  const resolution = await resolveContentMode(projectRoot);
  const unsupported = resolution.issues.find((issue) => issue.code === "unsupported-content-format");
  if (unsupported !== undefined) {
    const classified = classifyVersionMismatch(unsupported.message);
    if (classified === "newer-version-project") {
      throw new ProjectOpenError(
        "newer-version-project",
        "这个项目的内容格式高于当前版本支持范围，已只读拦截以保护原文件。",
        "请升级桌面应用到更新版本后再打开此项目。",
      );
    }
    throw new ProjectOpenError(
      "legacy-or-incomplete-project",
      "这个项目的内容结构版本已停止兼容或未初始化完整，当前版本已只读拦截。",
      "请使用受支持的规范项目，或新建项目后迁入已有文稿。",
    );
  }
  if (resolution.mode === "legacy") {
    throw new ProjectOpenError(
      "legacy-or-incomplete-project",
      "这个项目属于早期旧格式目录（缺少内容树格式版本声明），当前桌面端已只读拦截未作任何修改。",
      "建议在命令行中升级或新建规范内容树项目后，再在桌面端打开。",
    );
  }

  return {
    projectRoot,
    projectName: config.projectName?.trim() || path.basename(projectRoot),
    config,
    mode: resolution.mode,
    formatVersion: contentFormatVersion(config),
    contentRootExists: resolution.contentRootExists,
    issues: [...configIssues, ...resolution.issues],
  };
}

/** 读取一个 UTF-8 文本文件；文件不存在返回 null。 */
export async function readTextFileOrNull(absPath: string): Promise<string | null> {
  try {
    return await readFile(absPath, "utf8");
  } catch {
    return null;
  }
}
