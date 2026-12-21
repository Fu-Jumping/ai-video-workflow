import fs from "fs-extra";
import path from "node:path";

import {
  generatedLocalSurfaceIgnoreBlock,
  sharedAgentDocsBoundaryPath,
  sharedAgentDocsDir,
  sharedAgentDocsReadmePath,
  sharedAgentEntryContent,
  sharedAiWorkspaceDocs
} from "./agent-workspace.js";
import { assertNoSymlinkInsideRoot, copyDirectory, writeFileIfMissing } from "./fs-utils.js";
import { CliUserError } from "./cli-errors.js";
import { resolvePackRoot } from "./paths.js";
import { DEFAULT_PACK } from "./constants.js";
import { assertCanSyncProject } from "./project-root.js";
import type { Ide, SyncProjectOptions } from "./types.js";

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

export async function ensureProjectGitignore(projectRoot: string): Promise<void> {
  const gitignorePath = path.join(projectRoot, ".gitignore");
  await assertNoSymlinkInsideRoot(projectRoot, gitignorePath, ".gitignore");
  const marker = "ai-video-workflow generated and local surfaces";
  const gitignoreStat = await fs.lstat(gitignorePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!gitignoreStat) {
    await fs.writeFile(gitignorePath, `${generatedLocalSurfaceIgnoreBlock}\n`, "utf8");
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
    await fs.writeFile(gitignorePath, `${content}${separator}${missingEntries.join(eol)}${eol}`, "utf8");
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
  await fs.writeFile(gitignorePath, `${content}${separator}${normalizedBlock}${eol}`, "utf8");
}

async function writeGeneratedRuntimeFile(projectRoot: string, filePath: string, content: string): Promise<void> {
  await assertNoSymlinkInsideRoot(projectRoot, filePath);
  await fs.ensureDir(path.dirname(filePath));
  await assertNoSymlinkInsideRoot(projectRoot, filePath);
  await fs.writeFile(filePath, content, "utf8");
}

async function copyPackDirectoryIfExists(
  projectRoot: string,
  packRoot: string,
  relSubpath: string,
  dest: string
): Promise<void> {
  const source = path.join(packRoot, ...relSubpath.split("/").filter(Boolean));
  if (await fs.pathExists(source)) {
    await copyDirectory(source, dest, projectRoot);
    return;
  }
  // A partial custom pack may omit some runtime surfaces; fall back to the official pack so a
  // custom-pack project still gets a complete, verify-passing IDE runtime mirror.
  const officialSource = path.join(packRoot, "..", DEFAULT_PACK, ...relSubpath.split("/").filter(Boolean));
  if (await fs.pathExists(officialSource)) {
    await copyDirectory(officialSource, dest, projectRoot);
  }
}

async function syncCodex(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  const codexRoot = path.join(projectRoot, ".codex");
  await assertNoSymlinkInsideRoot(projectRoot, codexRoot);
  await fs.ensureDir(codexRoot);
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(codexRoot, "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(codexRoot, "ai-video-workflow", "workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(codexRoot, "ai-video-workflow", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(codexRoot, "ai-video-workflow", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(codexRoot, "ai-video-workflow", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(codexRoot, "ai-video-workflow", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(codexRoot, "ai-video-workflow", "WORKFLOW_OVERVIEW.md"),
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
      "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），严禁篡改 `.avw/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对路径。",
      "- 保持 `.codex/ai-video-workflow/` 作为完整运行镜像，`.codex/skills/` 作为运行技能入口。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（或 MCP `review_push`）推送待审批次；收到返修意见时优先读取 `文档/智能体工作区/待返修批注.md`。",
      "- 平台记忆不是项目事实源。"
    ].join("\n")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(codexRoot, "repo-context.md"),
    [
      "# 仓库上下文",
      "",
      "- 产品仓库：`ai-video-workflow`",
      "- 默认工作流包：`official-ai-video`",
      "- 共享入口：`AGENTS.md`",
      `- 共享 AI 文档：\`${sharedAgentDocsDir}/\``,
      "- 事实源：`project-step-files`",
      "- 运行镜像：`.codex/ai-video-workflow/`",
      "- 运行技能：`.codex/skills/`"
    ].join("\n")
  );
}

async function syncCursor(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".cursor", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(projectRoot, ".cursor", "ai-video-workflow", "workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(projectRoot, ".cursor", "ai-video-workflow", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".cursor", "ai-video-workflow", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(projectRoot, ".cursor", "ai-video-workflow", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(projectRoot, ".cursor", "ai-video-workflow", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".cursor", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"),
    await fs.readFile(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), "utf8")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".cursor", "rules", "ai-video-workflow.mdc"),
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
      "- `.cursor/ai-video-workflow/` 是运行镜像。",
      "- `.cursor/skills/` 是适配器可用的技能包。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四文件合同完整。",
      "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），严禁篡改 `.avw/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对链接。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（或 MCP `review_push`）推送待审批次；收到返修意见时优先读取 `文档/智能体工作区/待返修批注.md`。",
      "- 平台记忆不是项目事实源。"
    ].join("\n")
  );
}

async function syncClaudeCode(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".claude", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(projectRoot, ".claude", "ai-video-workflow", "workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(projectRoot, ".claude", "ai-video-workflow", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".claude", "ai-video-workflow", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(projectRoot, ".claude", "ai-video-workflow", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(projectRoot, ".claude", "ai-video-workflow", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".claude", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"),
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
      "5. `.claude/ai-video-workflow/WORKFLOW_OVERVIEW.md`",
      "6. `.claude/skills/<skill>/SKILL.md`",
      "7. 项目中的步骤源文件",
      "",
      "## 运行边界",
      "",
      "- `.claude/ai-video-workflow/` 是生成的运行镜像。",
      "- `.claude/skills/` 包含适配器可用的技能包。",
      "- `.claude/commands/ai-video-workflow.md` 是命令式交接入口。",
      "- 不要把生成的 Obsidian 投影文件当作工作流源文件来编辑。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四文件合同完整。",
      "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），严禁篡改 `.avw/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对链接。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（或 MCP 工具 `review_push`）推送待审批次；收到返修意见时优先读取 `文档/智能体工作区/待返修批注.md`。",
      "- 平台记忆不是项目事实源。"
    ].join("\n"),
    projectRoot
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".claude", "commands", "ai-video-workflow.md"),
    [
      "# AI 视频工作流命令入口",
      "",
      "处理这个项目时：",
      "",
      "1. 读取 `project.config.yaml`。",
      "2. 读取 `AGENTS.md`。",
      `3. 读取 \`${sharedAgentDocsReadmePath}\` 和 \`${sharedAgentDocsBoundaryPath}\`。`,
      "4. 读取 `.claude/ai-video-workflow/WORKFLOW_OVERVIEW.md`。",
      "5. 使用 `.claude/skills/film-workflow/SKILL.md` 执行工作流。",
      "6. 只有在改变项目事实时才编辑步骤源文件；严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），严禁篡改 `.avw/shot-overrides.json`，修改 `03_分镜与镜头/` 后须留意锁定冲突提示并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "7. 修改后运行 `ai-video-workflow content assemble --project <path>` 与 `ai-video-workflow verify --project <path> --ide claude-code`。",
      "8. 校验通过后执行 `ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（或 MCP 工具 `review_push`）推送至桌面端集中审核；若导演提出返修意见，优先读取 `文档/智能体工作区/待返修批注.md` 修订后重推。",
      "",
      "不要把 `.claude/ai-video-workflow/`、生成的 Obsidian vault 文件、MCP 资源或平台记忆当作上游创作事实源。源文件是 `project-step-files`。"
    ].join("\n")
  );
}

async function syncTrae(repoRoot: string, projectRoot: string, packRoot: string): Promise<void> {
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".trae", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow", path.join(projectRoot, ".trae", "specs", "ai-video-workflow"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills-longform", path.join(projectRoot, ".trae", "documents", "ai-video-workflow", "skills"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "skills", path.join(projectRoot, ".trae", "documents", "ai-video-workflow", "skill-bundles"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "templates", path.join(projectRoot, ".trae", "documents", "ai-video-workflow", "templates"));
  await copyPackDirectoryIfExists(projectRoot, packRoot, "workflow/indexes", path.join(projectRoot, ".trae", "documents", "ai-video-workflow", "indexes"));
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".trae", "documents", "ai-video-workflow", "WORKFLOW_OVERVIEW.md"),
    await fs.readFile(path.join(repoRoot, "WORKFLOW_OVERVIEW.md"), "utf8")
  );
  await writeGeneratedRuntimeFile(
    projectRoot,
    path.join(projectRoot, ".trae", "rules", "ai-video-workflow.md"),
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
      "4. `.trae/rules/ai-video-workflow.md`",
      "5. `.trae/documents/ai-video-workflow/WORKFLOW_OVERVIEW.md`",
      "6. `.trae/skills/<skill>/SKILL.md`",
      "7. 项目中的步骤源文件",
      "",
      "## 运行边界",
      "",
      "- `project-step-files` 是事实源。",
      "- `.trae/skills/` 包含适配器可用的技能包。",
      "- `.trae/specs/ai-video-workflow/` 包含生成的工作流规格。",
      "- `.trae/documents/ai-video-workflow/` 是生成的运行镜像。",
      "- 不要把生成的 Obsidian 投影文件当作工作流源文件来编辑。",
      "- 保持步骤三和步骤四逐镜头对齐。",
      "- 保持步骤四文件合同完整。",
      "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），严禁篡改 `.avw/shot-overrides.json`；修改 `03_分镜与镜头/` 后须留意锁定冲突提示，并保留 `[@显示名](ref:实体编号)` 引用标签。",
      "- 只使用相对链接。",
      "- 修改正式文件并运行 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（或 MCP `review_push`）推送待审批次；收到返修意见时优先读取 `文档/智能体工作区/待返修批注.md`。",
      "- 平台记忆不是项目事实源。"
    ].join("\n")
  );
}

async function syncIde(repoRoot: string, projectRoot: string, packRoot: string, ide: Ide): Promise<void> {
  switch (ide) {
    case "codex":
      await syncCodex(repoRoot, projectRoot, packRoot);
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

export async function syncProject(options: SyncProjectOptions): Promise<void> {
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
  await ensureProjectGitignore(options.projectRoot);
  await syncIde(options.repoRoot, options.projectRoot, packRoot, options.ide);
}
