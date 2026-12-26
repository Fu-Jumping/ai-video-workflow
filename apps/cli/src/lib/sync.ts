import fs from "fs-extra";
import path from "node:path";

import {
  CORE_AGENT_SKILL_NAMES,
  EXTRA_HOST_POINTER_SPECS,
  MANAGED_HOST_POINTER_MARKER,
  OPEN_STANDARD_SKILLS_DIR,
  buildExtraHostPointerContent,
  generatedLocalSurfaceIgnoreBlock,
  sharedAgentDocsBoundaryPath,
  sharedAgentDocsDir,
  sharedAgentDocsReadmePath,
  sharedAgentEntryContent,
  sharedAgentEntryPath,
  sharedAiWorkspaceDocs
} from "./agent-workspace.js";
import { assertNoSymlinkInsideRoot, copyDirectory, writeFileIfMissing, writeTextAtomic } from "./fs-utils.js";
import { CliUserError } from "./cli-errors.js";
import { resolvePackRoot } from "./paths.js";
import { DEFAULT_PACK, SUPPORTED_IDES } from "./constants.js";
import { readProjectConfig, setProjectPrimaryIde } from "./project-config.js";
import { withProjectFileLock } from "./project-file-lock.js";
import { assertCanSyncProject } from "./project-root.js";
import type { Ide, SyncProjectOptions } from "./types.js";

export interface IdeRuntimeRequirement {
  path: string;
  label: string;
}

export const IDE_DISPLAY_LABELS: Record<Ide, string> = {
  codex: "Codex",
  cursor: "Cursor",
  "claude-code": "Claude Code",
  trae: "Trae"
};

export const IDE_RUNTIME_REQUIREMENTS: Record<Ide, readonly IdeRuntimeRequirement[]> = {
  codex: [
    { path: ".codex/cranefilm/WORKFLOW_OVERVIEW.md", label: "Codex runtime overview" },
    { path: ".codex/skills/film-workflow/SKILL.md", label: "Codex runtime skill bundle" },
    { path: ".codex/agent-rules.md", label: "Codex agent rules" },
    { path: ".codex/repo-context.md", label: "Codex repo context" }
  ],
  cursor: [
    { path: ".cursor/rules/cranefilm.mdc", label: "Cursor rule entry" },
    { path: ".cursor/skills/film-workflow/SKILL.md", label: "Cursor runtime skill bundle" },
    { path: ".cursor/cranefilm/WORKFLOW_OVERVIEW.md", label: "Cursor runtime overview" }
  ],
  "claude-code": [
    { path: "CLAUDE.md", label: "Claude Code root entry" },
    { path: ".claude/commands/cranefilm.md", label: "Claude Code command entry" },
    { path: ".claude/skills/film-workflow/SKILL.md", label: "Claude Code runtime skill bundle" },
    { path: ".claude/cranefilm/WORKFLOW_OVERVIEW.md", label: "Claude Code runtime overview" }
  ],
  trae: [
    { path: "AGENTS.md", label: "Trae compatibility entry" },
    { path: ".trae/rules/cranefilm.md", label: "Trae rule entry" },
    { path: ".trae/skills/film-workflow/SKILL.md", label: "Trae runtime skill bundle" },
    { path: ".trae/specs/cranefilm/indexes/capability-index.md", label: "Trae workflow specs" },
    { path: ".trae/documents/cranefilm/WORKFLOW_OVERVIEW.md", label: "Trae runtime overview" }
  ]
};

export interface ProjectIdeSyncItem {
  ide: Ide;
  label: string;
  isPrimary: boolean;
  synced: boolean;
  missingRelPaths: string[];
  presentCount: number;
  requiredCount: number;
}

export interface ProjectIdeSyncSummary {
  primaryIde: Ide;
  sharedWorkspaceReady: boolean;
  agentsMdExists: boolean;
  agentSkillsReady: boolean;
  extraHostPointersReady: boolean;
  ides: ProjectIdeSyncItem[];
}

export interface SyncProjectIdesOptions {
  repoRoot: string;
  projectRoot: string;
  ides: readonly Ide[];
  pack?: string;
  primaryIde?: Ide;
}

export const LEGACY_BRAND_MIRROR_DIRS: Record<Ide, readonly string[]> = {
  codex: [".codex/ai-video-workflow"],
  cursor: [".cursor/ai-video-workflow"],
  "claude-code": [".claude/ai-video-workflow"],
  trae: [".trae/specs/ai-video-workflow", ".trae/documents/ai-video-workflow"]
};

export interface SyncProjectResult {
  skippedCustomHostPointers: string[];
  cleanedLegacyMirrorDirs: string[];
}

export interface SyncProjectIdesResult {
  syncedIdes: Ide[];
  primaryIde: Ide;
  configUpdated: boolean;
  status: ProjectIdeSyncSummary;
  skippedCustomHostPointers: string[];
  cleanedLegacyMirrorDirs: string[];
}

const LEGACY_SHARED_AGENT_DOC_PATHS: readonly string[] = [
  `${sharedAgentDocsDir}/入口说明.md`,
  `${sharedAgentDocsDir}/边界说明.md`,
  `${sharedAgentDocsDir}/智能体交接.md`,
  `${sharedAgentDocsDir}/安全边界.md`,
  `${sharedAgentDocsDir}/平台矩阵.md`,
  `${sharedAgentDocsDir}/入口协调.md`
];

async function regularFileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function ensureSharedAgentWorkspace(projectRoot: string): Promise<void> {
  await writeFileIfMissing(path.join(projectRoot, "AGENTS.md"), sharedAgentEntryContent(), projectRoot);
  const legacyBoundaryPath = path.join(projectRoot, sharedAgentDocsDir, "边界说明.md");
  const newBoundaryPath = path.join(projectRoot, sharedAgentDocsBoundaryPath);
  if ((await fs.pathExists(legacyBoundaryPath)) && !(await fs.pathExists(newBoundaryPath))) {
    // 兼容既有 6 文件布局的旧项目：保留原 6 文件结构，不注入半迁移的 边界与交接.md。
    return;
  }
  for (const [fileName, content] of Object.entries(sharedAiWorkspaceDocs)) {
    await writeFileIfMissing(path.join(projectRoot, sharedAgentDocsDir, fileName), content, projectRoot);
  }
}

async function syncManagedSkillsDirectory(
  projectRoot: string,
  packRoot: string,
  targetSkillsRoot: string,
  label: string
): Promise<void> {
  const officialSkillsRoot = path.resolve(packRoot, "..", DEFAULT_PACK, "skills");
  const packSkillsRoot = path.resolve(packRoot, "skills");
  const isSameRoot =
    process.platform === "win32"
      ? officialSkillsRoot.toLowerCase() === packSkillsRoot.toLowerCase()
      : officialSkillsRoot === packSkillsRoot;
  const sourceSkillsRoots: string[] = [];
  if (!isSameRoot && (await fs.pathExists(officialSkillsRoot))) {
    sourceSkillsRoots.push(officialSkillsRoot);
  }
  if (await fs.pathExists(packSkillsRoot)) {
    sourceSkillsRoots.push(packSkillsRoot);
  }
  if (sourceSkillsRoots.length === 0) {
    return;
  }

  // 自定义包只覆盖部分技能时，先以官方核心技能为底，再用包内同名技能目录叠加覆盖。
  const selectedSkills = new Map<string, string>();
  for (const sourceRoot of sourceSkillsRoots) {
    const entries = await fs.readdir(sourceRoot, { withFileTypes: true });
    for (const entry of entries) {
      const srcSkillPath = path.join(sourceRoot, entry.name);
      if (entry.isSymbolicLink()) {
        throw new CliUserError(`拒绝复制符号链接技能源：${srcSkillPath}`);
      }
      if (!entry.isDirectory()) {
        continue;
      }
      selectedSkills.set(entry.name, srcSkillPath);
    }
  }
  if (selectedSkills.size === 0) {
    return;
  }

  await assertNoSymlinkInsideRoot(projectRoot, targetSkillsRoot, label);
  await fs.ensureDir(targetSkillsRoot);
  await assertNoSymlinkInsideRoot(projectRoot, targetSkillsRoot, label);

  for (const [skillName, srcSkillPath] of selectedSkills.entries()) {
    const destSkillPath = path.join(targetSkillsRoot, skillName);
    await assertNoSymlinkInsideRoot(projectRoot, destSkillPath, `${label}/${skillName}`);
    const existingDestStat = await fs.lstat(destSkillPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (existingDestStat) {
      if (existingDestStat.isSymbolicLink()) {
        throw new CliUserError(`目标技能目录是符号链接，已拒绝清理：${destSkillPath}`);
      }
      // 仅清理 pack 名单内技能子目录的旧文件，保持用户自建非 pack 技能目录绝对不动。
      await fs.rm(destSkillPath, { recursive: true, force: true });
    }
    await copyDirectory(srcSkillPath, destSkillPath, projectRoot);
  }
}

async function syncOpenStandardSkills(projectRoot: string, packRoot: string): Promise<void> {
  const agentsRoot = path.join(projectRoot, ".agents");
  const targetSkillsRoot = path.join(agentsRoot, "skills");
  await assertNoSymlinkInsideRoot(projectRoot, agentsRoot, ".agents");
  await syncManagedSkillsDirectory(projectRoot, packRoot, targetSkillsRoot, OPEN_STANDARD_SKILLS_DIR);
}

async function syncExtraHostPointers(projectRoot: string): Promise<string[]> {
  const legacyBoundaryPath = path.join(projectRoot, sharedAgentDocsDir, "边界说明.md");
  const newBoundaryPath = path.join(projectRoot, sharedAgentDocsBoundaryPath);
  const useLegacyBoundary = (await fs.pathExists(legacyBoundaryPath)) && !(await fs.pathExists(newBoundaryPath));
  const skippedCustomHostPointers: string[] = [];

  for (const spec of EXTRA_HOST_POINTER_SPECS) {
    const targetPath = path.join(projectRoot, ...spec.relPath.split("/"));
    await assertNoSymlinkInsideRoot(projectRoot, targetPath, spec.relPath);
    const existingStat = await fs.lstat(targetPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    const content = useLegacyBoundary
      ? buildExtraHostPointerContent({
          hostLabel: spec.hostLabel,
          linkPrefix: spec.linkPrefix,
          boundaryRelPath: `${sharedAgentDocsDir}/边界说明.md`
        })
      : spec.content;

    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new CliUserError(`目标引导文件必须是普通非软链文件：${targetPath}`);
      }
      const existingContent = await fs.readFile(targetPath, "utf8");
      const normalizedExisting = existingContent.replace(/^\uFEFF/u, "").trimStart();
      if (!normalizedExisting.startsWith(MANAGED_HOST_POINTER_MARKER)) {
        // 用户自定义文件（首部不含托管标记）：绝不覆盖，记录并回显。
        skippedCustomHostPointers.push(spec.relPath);
        continue;
      }
      if (existingContent !== content) {
        await writeTextAtomic(targetPath, content);
      }
      continue;
    }

    await fs.ensureDir(path.dirname(targetPath));
    await assertNoSymlinkInsideRoot(projectRoot, targetPath, spec.relPath);
    await writeTextAtomic(targetPath, content);
  }
  return skippedCustomHostPointers;
}

export async function ensureProjectGitignore(projectRoot: string): Promise<void> {
  const gitignorePath = path.join(projectRoot, ".gitignore");
  await assertNoSymlinkInsideRoot(projectRoot, gitignorePath, ".gitignore");
  const marker = "cranefilm generated and local surfaces";
  const gitignoreStat = await fs.lstat(gitignorePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!gitignoreStat) {
    await writeTextAtomic(gitignorePath, `${generatedLocalSurfaceIgnoreBlock}\n`);
    return;
  }
  if (gitignoreStat.isSymbolicLink() || !gitignoreStat.isFile()) {
    throw new CliUserError(`.gitignore must be a regular non-symlink file: ${gitignorePath}`);
  }

  const content = await fs.readFile(gitignorePath, "utf8");
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  if (content.includes(marker)) {
    const existingLines = new Set(
      content
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
    );
    const requiredEntries = generatedLocalSurfaceIgnoreBlock
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    const missingEntries = requiredEntries.filter((entry) => !existingLines.has(entry));
    if (missingEntries.length === 0) {
      return;
    }
    const separator = content.length === 0 || content.endsWith("\n") ? "" : eol;
    await writeTextAtomic(gitignorePath, `${content}${separator}${missingEntries.join(eol)}${eol}`);
    return;
  }

  const normalizedBlock =
    eol === "\r\n" ? generatedLocalSurfaceIgnoreBlock.replace(/\n/gu, "\r\n") : generatedLocalSurfaceIgnoreBlock;
  const separator =
    content.length === 0
      ? ""
      : content.endsWith("\r\n\r\n") || content.endsWith("\n\n")
        ? ""
        : content.endsWith("\n")
          ? eol
          : `${eol}${eol}`;
  await writeTextAtomic(gitignorePath, `${content}${separator}${normalizedBlock}${eol}`);
}

async function writeGeneratedRuntimeFile(projectRoot: string, filePath: string, content: string): Promise<void> {
  await assertNoSymlinkInsideRoot(projectRoot, filePath);
  const existingStat = await fs.lstat(filePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new CliUserError(`运行镜像目标必须是普通非软链文件：${filePath}`);
  }
  await fs.ensureDir(path.dirname(filePath));
  await assertNoSymlinkInsideRoot(projectRoot, filePath);
  await writeTextAtomic(filePath, content);
}

async function copyPackDirectoryIfExists(
  projectRoot: string,
  packRoot: string,
  relSubpath: string,
  dest: string
): Promise<void> {
  const segments = relSubpath.split("/").filter(Boolean);
  const officialSource = path.resolve(packRoot, "..", DEFAULT_PACK, ...segments);
  const source = path.resolve(packRoot, ...segments);
  const isSameSource =
    process.platform === "win32"
      ? officialSource.toLowerCase() === source.toLowerCase()
      : officialSource === source;
  const hasOfficial = !isSameSource && (await fs.pathExists(officialSource));
  const hasCustom = await fs.pathExists(source);
  if (!hasOfficial && !hasCustom) {
    return;
  }
  await assertNoSymlinkInsideRoot(projectRoot, dest);
  const existingDestStat = await fs.lstat(dest).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (existingDestStat) {
    if (existingDestStat.isSymbolicLink() || !existingDestStat.isDirectory()) {
      throw new CliUserError(`托管运行镜像目录必须是普通非软链目录：${dest}`);
    }
    // 清理上一版本残留在托管镜像子目录中的已删除旧文件，避免旧模板/旧规则长期误导外部 AI。
    await fs.rm(dest, { recursive: true, force: true });
  }
  // A partial custom pack may override only a subset of runtime surfaces (e.g. Step 6/7 templates);
  // mirror the official pack baseline first and overlay custom pack files on top so relative links
  // across IDE runtime mirrors remain complete and verify cleanly.
  if (hasOfficial) {
    await copyDirectory(officialSource, dest, projectRoot);
  }
  if (hasCustom) {
    await copyDirectory(source, dest, projectRoot);
  }
}

async function syncCodex(repoRoot: string, projectRoot: string, packRoot: string, packName: string): Promise<void> {
  const codexRoot = path.join(projectRoot, ".codex");
  await assertNoSymlinkInsideRoot(projectRoot, codexRoot);
  await fs.ensureDir(codexRoot);
  await syncManagedSkillsDirectory(projectRoot, packRoot, path.join(codexRoot, "skills"), ".codex/skills");
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(codexRoot, "cranefilm", "workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(codexRoot, "cranefilm", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(codexRoot, "cranefilm", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(codexRoot, "cranefilm", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(codexRoot, "cranefilm", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(codexRoot, "cranefilm", "WORKFLOW_OVERVIEW.md"),
    await fs.readFile(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), "utf8")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(codexRoot, "README.md"),
    [
      "# Codex 运行入口",
      "",
      `请先读取 \`AGENTS.md\` 和 \`${sharedAgentDocsDir}/\`。\`.codex/agent-rules.md\`、\`.codex/repo-context.md\` 和 \`.codex/skills/\` 是 Codex 运行入口。`,
      "",
      "`project-step-files` 是事实源；`.codex/` 是运行镜像。"
    ].join("\n")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(codexRoot, "agent-rules.md"),
    [
      "# Codex 智能体规则",
      "",
      "运行规则摘要：",
      `- 修改项目文件前先读取 \`AGENTS.md\` 和 \`${sharedAgentDocsDir}/\`。`,
      "- 将 `project-step-files` 作为事实源。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四固定文件合同。",
      "- 严禁手改 4 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`），严禁篡改 `.cranefilm/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对路径。",
      "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
      "- 保持 `.codex/cranefilm/` 作为完整运行镜像，`.codex/skills/` 作为运行技能入口。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `cranefilm review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送待审批次；收到返修意见时优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 核对修订。",
      "- 平台记忆不是项目事实源。"
    ].join("\n")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(codexRoot, "repo-context.md"),
    [
      "# 仓库上下文",
      "",
      "- 产品仓库：`cranefilm`",
      `- 默认工作流包：\`${packName}\``,
      "- 共享入口：`AGENTS.md`",
      `- 共享 AI 文档：\`${sharedAgentDocsDir}/\``,
      "- 事实源：`project-step-files`",
      "- 运行镜像：`.codex/cranefilm/`",
      "- 运行技能：`.codex/skills/`"
    ].join("\n")
  );
}

async function syncCursor(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  await syncManagedSkillsDirectory(projectRoot, packRoot, path.join(projectRoot, ".cursor", "skills"), ".cursor/skills");
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(projectRoot, ".cursor", "cranefilm", "workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(projectRoot, ".cursor", "cranefilm", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".cursor", "cranefilm", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(projectRoot, ".cursor", "cranefilm", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(projectRoot, ".cursor", "cranefilm", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".cursor", "cranefilm", "WORKFLOW_OVERVIEW.md"),
    await fs.readFile(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), "utf8")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".cursor", "rules", "cranefilm.mdc"),
    [
      "---",
      "description: AI video workflow runtime entry",
      "alwaysApply: true",
      "---",
      "",
      "# AI 视频工作流",
      "",
      `- 先读取 \`AGENTS.md\` 和 \`${sharedAgentDocsDir}/\`。`,
      "- 将项目已启用步骤文件作为事实源；研究模式包含步骤零到步骤七，剧本模式包含步骤一到步骤七。",
      "- 将 `project-step-files` 作为跨智能体共享事实源。",
      "- `.cursor/cranefilm/` 是运行镜像。",
      "- `.cursor/skills/` 是适配器可用的技能包。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四文件合同完整。",
      "- 严禁手改 4 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`），严禁篡改 `.cranefilm/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对链接。",
      "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `cranefilm review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送待审批次；收到返修意见时优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 核对修订。",
      "- 平台记忆不是项目事实源。"
    ].join("\n")
  );
}

async function syncClaudeCode(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  await syncManagedSkillsDirectory(projectRoot, packRoot, path.join(projectRoot, ".claude", "skills"), ".claude/skills");
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(projectRoot, ".claude", "cranefilm", "workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(projectRoot, ".claude", "cranefilm", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".claude", "cranefilm", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(projectRoot, ".claude", "cranefilm", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(projectRoot, ".claude", "cranefilm", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".claude", "cranefilm", "WORKFLOW_OVERVIEW.md"),
    await fs.readFile(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), "utf8")
  );
  await writeFileIfMissing(
    path.join(projectRoot, "CLAUDE.md"),
    [
      "# Claude Code 运行入口",
      "",
      "这是 Claude Code 专属入口。它不替代 `AGENTS.md`。",
      "",
      "将项目已启用步骤文件作为事实源。将 `project-step-files` 作为共享事实源。",
      "",
      "## 阅读顺序",
      "",
      "1. `project.config.yaml`",
      "2. `AGENTS.md`",
      `3. \`${sharedAgentDocsReadmePath}\``,
      "4. `CLAUDE.md`",
      "5. `.claude/cranefilm/WORKFLOW_OVERVIEW.md`",
      "6. `.claude/skills/<skill>/SKILL.md`",
      "7. 项目中的步骤源文件",
      "",
      "## 运行边界",
      "",
      "- `.claude/cranefilm/` 是生成的运行镜像。",
      "- `.claude/skills/` 包含适配器可用的技能包。",
      "- `.claude/commands/cranefilm.md` 是命令式交接入口。",
      "- 不要把生成的 Obsidian 投影文件当作工作流源文件来编辑。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四文件合同完整。",
      "- 严禁手改 4 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`），严禁篡改 `.cranefilm/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对链接。",
      "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `cranefilm review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP 工具 `review_push({ resolves })`）推送待审批次；收到返修意见时优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 核对修订。",
      "- 平台记忆不是项目事实源。"
    ].join("\n"),
    projectRoot
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".claude", "commands", "cranefilm.md"),
    [
      "# AI 视频工作流命令入口",
      "",
      "处理这个项目时：",
      "",
      "1. 读取 `project.config.yaml`。",
      "2. 读取 `AGENTS.md`。",
      `3. 读取 \`${sharedAgentDocsReadmePath}\` 和 \`${sharedAgentDocsBoundaryPath}\`。`,
      "4. 读取 `.claude/cranefilm/WORKFLOW_OVERVIEW.md`。",
      "5. 使用 `.claude/skills/film-workflow/SKILL.md` 执行工作流。",
      "6. 只有在改变项目事实时才编辑步骤源文件；严禁手改 4 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`），严禁篡改 `.cranefilm/shot-overrides.json`，修改 `03_分镜与镜头/` 后须留意锁定冲突提示并保留 `[@显示名](ref:实体编号)` 引用标签；凡被正式采纳的外部资料须复制到项目对应目录（图片进 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
      "7. 修改后运行 `cranefilm content assemble --project <path>` 与 `cranefilm verify --project <path> --ide claude-code`。",
      "8. 校验通过后执行 `cranefilm review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP 工具 `review_push({ resolves })`）推送至桌面端集中审核；若导演提出返修意见，优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 核对修订后重推。",
      "",
      "不要把 `.claude/cranefilm/`、生成的 Obsidian vault 文件、MCP 资源或平台记忆当作上游创作事实源。源文件是 `project-step-files`。"
    ].join("\n")
  );
}

async function syncTrae(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  await syncManagedSkillsDirectory(projectRoot, packRoot, path.join(projectRoot, ".trae", "skills"), ".trae/skills");
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(projectRoot, ".trae", "specs", "cranefilm"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(projectRoot, ".trae", "documents", "cranefilm", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".trae", "documents", "cranefilm", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(projectRoot, ".trae", "documents", "cranefilm", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(projectRoot, ".trae", "documents", "cranefilm", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".trae", "documents", "cranefilm", "WORKFLOW_OVERVIEW.md"),
    await fs.readFile(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), "utf8")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".trae", "rules", "cranefilm.md"),
    [
      "# AI 视频工作流 Trae 运行入口",
      "",
      "将项目已启用步骤文件作为事实源。",
      "",
      "## 阅读顺序",
      "",
      "1. `project.config.yaml`",
      "2. `AGENTS.md`",
      `3. \`${sharedAgentDocsReadmePath}\``,
      "4. `.trae/rules/cranefilm.md`",
      "5. `.trae/documents/cranefilm/WORKFLOW_OVERVIEW.md`",
      "6. `.trae/skills/<skill>/SKILL.md`",
      "7. 项目中的步骤源文件",
      "",
      "## 运行边界",
      "",
      "- `project-step-files` 是事实源。",
      "- `.trae/skills/` 包含适配器可用的技能包。",
      "- `.trae/specs/cranefilm/` 包含生成的工作流规格。",
      "- `.trae/documents/cranefilm/` 是生成的运行镜像。",
      "- 不要把生成的 Obsidian 投影文件当作工作流源文件来编辑。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四文件合同完整。",
      "- 严禁手改 4 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`、`06_执行计划/03_剪映后期剪辑清单.md`），严禁篡改 `.cranefilm/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对链接。",
      "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `cranefilm review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送待审批次；收到返修意见时优先通过 `cranefilm review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 核对修订。",
      "- 平台记忆不是项目事实源。"
    ].join("\n")
  );
}

async function syncIde(repoRoot: string, projectRoot: string, packRoot: string, packName: string, ide: Ide): Promise<void> {
  switch (ide) {
    case "codex":
      await syncCodex(repoRoot, projectRoot, packRoot, packName);
      break;
    case "cursor":
      await syncCursor(repoRoot, projectRoot, packRoot);
      break;
    case "claude-code":
      await syncClaudeCode(repoRoot, projectRoot, packRoot);
      break;
    case "trae":
      await syncTrae(repoRoot, projectRoot, packRoot);
      break;
  }
}

async function cleanupLegacyBrandMirrorDirs(projectRoot: string, ide: Ide): Promise<string[]> {
  const cleaned: string[] = [];
  for (const relDir of LEGACY_BRAND_MIRROR_DIRS[ide]) {
    const targetPath = path.join(projectRoot, ...relDir.split("/"));
    const existingStat = await fs.lstat(targetPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!existingStat) {
      continue;
    }
    await assertNoSymlinkInsideRoot(projectRoot, targetPath, relDir);
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new CliUserError(`旧版遗留镜像路径不是普通非软链目录，已拒绝自动清理：${targetPath}`);
    }
    await fs.rm(targetPath, { recursive: true, force: true });
    cleaned.push(relDir);
  }
  return cleaned;
}

export async function syncProject(options: SyncProjectOptions): Promise<SyncProjectResult> {
  const packRoot = resolvePackRoot(options.repoRoot, options.pack);
  if (!(await fs.pathExists(path.join(packRoot, "pack.yaml")))) {
    throw new CliUserError(
      `Pack not found: ${options.pack} (expected at ${packRoot}). Check the project's project.config.yaml pack field or run init with --pack <name>.`
    );
  }
  await assertCanSyncProject(options.projectRoot, options.repoRoot);
  const rootStat = await fs.lstat(options.projectRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new CliUserError(`Project root must be a non-symlink directory: ${options.projectRoot}`);
  }
  await ensureSharedAgentWorkspace(options.projectRoot);
  await syncOpenStandardSkills(options.projectRoot, packRoot);
  const skippedCustomHostPointers = await syncExtraHostPointers(options.projectRoot);
  await ensureProjectGitignore(options.projectRoot);
  await syncIde(options.repoRoot, options.projectRoot, packRoot, options.pack, options.ide);
  const cleanedLegacyMirrorDirs = await cleanupLegacyBrandMirrorDirs(options.projectRoot, options.ide);
  return { skippedCustomHostPointers, cleanedLegacyMirrorDirs };
}

/**
 * 严格只读零写入：探测项目内各受支持宿主 IDE 运行镜像与共享智能体工作区文件是否齐全。
 */
export async function inspectProjectIdeSyncStatus(
  projectRoot: string,
  primaryIde: Ide
): Promise<ProjectIdeSyncSummary> {
  const [agentsMdExists, readmeExists, boundaryExists, legacyBoundaryExists, skillChecks, pointerChecks] = await Promise.all([
    regularFileExists(path.join(projectRoot, sharedAgentEntryPath)),
    regularFileExists(path.join(projectRoot, sharedAgentDocsReadmePath)),
    regularFileExists(path.join(projectRoot, sharedAgentDocsBoundaryPath)),
    regularFileExists(path.join(projectRoot, sharedAgentDocsDir, "边界说明.md")),
    Promise.all(
      CORE_AGENT_SKILL_NAMES.map((skillName) =>
        regularFileExists(path.join(projectRoot, ".agents", "skills", skillName, "SKILL.md"))
      )
    ),
    Promise.all(
      EXTRA_HOST_POINTER_SPECS.map((spec) =>
        regularFileExists(path.join(projectRoot, ...spec.relPath.split("/")))
      )
    )
  ]);

  let sharedDocsReady = readmeExists && boundaryExists;
  if (!sharedDocsReady && legacyBoundaryExists) {
    const legacyChecks = await Promise.all(
      LEGACY_SHARED_AGENT_DOC_PATHS.map((relPath) => regularFileExists(path.join(projectRoot, relPath)))
    );
    sharedDocsReady = legacyChecks.every(Boolean);
  }
  const sharedWorkspaceReady = agentsMdExists && sharedDocsReady;
  const agentSkillsReady = skillChecks.every(Boolean);
  const extraHostPointersReady = pointerChecks.every(Boolean);

  const ides: ProjectIdeSyncItem[] = await Promise.all(
    SUPPORTED_IDES.map(async (ide): Promise<ProjectIdeSyncItem> => {
      const requirements = IDE_RUNTIME_REQUIREMENTS[ide];
      const checks = await Promise.all(
        requirements.map(async (requirement) => ({
          path: requirement.path,
          exists: await regularFileExists(path.join(projectRoot, requirement.path))
        }))
      );
      const missingRelPaths = checks.filter((item) => !item.exists).map((item) => item.path);
      const requiredCount = requirements.length;
      const presentCount = requiredCount - missingRelPaths.length;
      return {
        ide,
        label: IDE_DISPLAY_LABELS[ide],
        isPrimary: ide === primaryIde,
        synced: missingRelPaths.length === 0,
        missingRelPaths,
        presentCount,
        requiredCount
      };
    })
  );

  return {
    primaryIde,
    sharedWorkspaceReady,
    agentsMdExists,
    agentSkillsReady,
    extraHostPointersReady,
    ides
  };
}

/**
 * 批量同步多个宿主 IDE 的运行镜像（全过程受 Level 1 跨进程写锁保护），并按需原子切换 project.config.yaml 主 IDE。
 */
export async function syncProjectIdes(options: SyncProjectIdesOptions): Promise<SyncProjectIdesResult> {
  const dedupedIdes: Ide[] = [];
  for (const rawIde of options.ides) {
    if (!SUPPORTED_IDES.includes(rawIde)) {
      throw new CliUserError(`Unsupported IDE: ${String(rawIde)}. Supported values: ${SUPPORTED_IDES.join(", ")}`);
    }
    if (!dedupedIdes.includes(rawIde)) {
      dedupedIdes.push(rawIde);
    }
  }
  if (options.primaryIde !== undefined && !SUPPORTED_IDES.includes(options.primaryIde)) {
    throw new CliUserError(
      `Unsupported primary IDE: ${String(options.primaryIde)}. Supported values: ${SUPPORTED_IDES.join(", ")}`
    );
  }
  if (dedupedIdes.length === 0 && options.primaryIde === undefined) {
    throw new CliUserError("syncProjectIdes requires at least one target IDE or a primaryIde.");
  }

  // 加跨进程写锁前先做 projectRoot 非软链目录校验，防止经由符号链接在外部目录创建 .cranefilm/ 锁文件。
  const preLockRootStat = await fs.lstat(options.projectRoot).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new CliUserError(`Project root does not exist: ${options.projectRoot}`);
    }
    throw error;
  });
  if (preLockRootStat.isSymbolicLink() || !preLockRootStat.isDirectory()) {
    throw new CliUserError(`Project root must be a non-symlink directory: ${options.projectRoot}`);
  }

  return withProjectFileLock(options.projectRoot, "project-write", async () => {
    const configResult = await readProjectConfig(options.projectRoot);
    if (!configResult.config || configResult.issues.length > 0) {
      throw new CliUserError(configResult.issues[0]?.message ?? "Invalid or missing project.config.yaml.");
    }
    const currentConfig = configResult.config;
    const effectivePack = options.pack ?? currentConfig.pack ?? DEFAULT_PACK;
    const effectivePrimaryIde: Ide = options.primaryIde ?? currentConfig.ide;

    const targetsToSync: Ide[] = [...dedupedIdes];
    if (options.primaryIde !== undefined && !targetsToSync.includes(options.primaryIde)) {
      const beforeStatus = await inspectProjectIdeSyncStatus(options.projectRoot, effectivePrimaryIde);
      const primaryItem = beforeStatus.ides.find((item) => item.ide === options.primaryIde);
      if (
        !primaryItem?.synced ||
        !beforeStatus.sharedWorkspaceReady ||
        !beforeStatus.agentSkillsReady ||
        !beforeStatus.extraHostPointersReady
      ) {
        targetsToSync.push(options.primaryIde);
      }
    }

    const skippedCustomHostPointerSet = new Set<string>();
    const cleanedLegacyMirrorDirSet = new Set<string>();
    if (targetsToSync.length === 0) {
      // 仅切换已同步主 IDE 时仍执行项目根与软链安全守卫。
      await assertCanSyncProject(options.projectRoot, options.repoRoot);
      const rootStat = await fs.lstat(options.projectRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new CliUserError(`Project root must be a non-symlink directory: ${options.projectRoot}`);
      }
    } else {
      for (const ide of targetsToSync) {
        const res = await syncProject({
          repoRoot: options.repoRoot,
          projectRoot: options.projectRoot,
          pack: effectivePack,
          ide
        });
        for (const relPath of res.skippedCustomHostPointers) {
          skippedCustomHostPointerSet.add(relPath);
        }
        for (const relDir of res.cleanedLegacyMirrorDirs) {
          cleanedLegacyMirrorDirSet.add(relDir);
        }
      }
    }

    let configUpdated = false;
    if (options.primaryIde !== undefined && options.primaryIde !== currentConfig.ide) {
      const updated = await setProjectPrimaryIde(options.projectRoot, options.primaryIde);
      if (!updated.config || updated.issues.length > 0) {
        throw new CliUserError(updated.issues[0]?.message ?? "Failed to update primary IDE in project.config.yaml.");
      }
      configUpdated = updated.updated;
    }

    const status = await inspectProjectIdeSyncStatus(options.projectRoot, effectivePrimaryIde);
    return {
      syncedIdes: targetsToSync,
      primaryIde: effectivePrimaryIde,
      configUpdated,
      status,
      skippedCustomHostPointers: [...skippedCustomHostPointerSet],
      cleanedLegacyMirrorDirs: [...cleanedLegacyMirrorDirSet]
    };
  });
}
