export const sharedAgentEntryPath = "AGENTS.md";
export const sharedAgentDocsDir = "文档/智能体工作区";
export const sharedAgentDocsReadmePath = `${sharedAgentDocsDir}/入口说明.md`;
export const sharedAgentDocsBoundaryPath = `${sharedAgentDocsDir}/边界与交接.md`;
export const sharedAgentDocsHandoffPath = `${sharedAgentDocsDir}/边界与交接.md`;

export const sharedAgentEntryMarkers = [
  "ai-video-workflow 共享智能体入口",
  sharedAgentDocsDir,
  "project-step-files"
] as const;

export const sharedAgentDocMarkers = [
  "ai-video-workflow 共享智能体工作区",
  "project-step-files",
  "平台记忆不是项目事实源"
] as const;

export const sharedAgentDocPaths = [
  sharedAgentDocsReadmePath,
  sharedAgentDocsBoundaryPath
] as const;

export const OPEN_STANDARD_SKILLS_DIR = ".agents/skills";
export const MANAGED_HOST_POINTER_MARKER = "<!-- ai-video-workflow:managed-host-pointer -->";

export const CORE_AGENT_SKILL_NAMES = [
  "film-workflow",
  "film-researcher",
  "film-planner",
  "film-setter",
  "film-storyboarder",
  "film-image-prompter",
  "film-video-prompter",
  "film-producer",
  "film-publisher"
] as const;

export interface ExtraHostPointerSpec {
  relPath: string;
  hostLabel: string;
  linkPrefix: "" | "../";
  content: string;
}

export function buildExtraHostPointerContent(options: {
  hostLabel: string;
  linkPrefix: "" | "../";
  boundaryRelPath?: string;
}): string {
  const { hostLabel, linkPrefix } = options;
  const boundaryRel = options.boundaryRelPath ?? sharedAgentDocsBoundaryPath;
  const agentsLink = `${linkPrefix}${sharedAgentEntryPath}`;
  const skillsLink = `${linkPrefix}${OPEN_STANDARD_SKILLS_DIR}/`;
  const readmeLink = `${linkPrefix}${sharedAgentDocsReadmePath}`;
  const boundaryLink = `${linkPrefix}${boundaryRel}`;
  return [
    MANAGED_HOST_POINTER_MARKER,
    `# ${hostLabel} 轻量工作流引导`,
    "",
    `本文件是 ${hostLabel} 的轻量引导指针，不替代 [AGENTS.md](${agentsLink})。`,
    "",
    "## 必读入口",
    "",
    `1. 共享规则入口：[AGENTS.md](${agentsLink})`,
    `2. 开放标准技能目录：[.agents/skills/](${skillsLink})`,
    `3. 智能体工作区说明：[${sharedAgentDocsReadmePath}](${readmeLink})`,
    `4. 边界与交接约定：[${boundaryRel}](${boundaryLink})`,
    "",
    "## 事实源与红线",
    "",
    "- 仅已启用步骤的 Markdown 文件（`project-step-files`）是唯一创作事实源；本引导文件、`.agents/skills/`、各编辑器运行镜像、`_views/obsidian/`、MCP 资源和平台记忆均不是项目事实源。",
    "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`）与 `.avw/shot-overrides.json`。",
    "- 正文只使用项目内相对链接；改完正式文稿后依次运行 `content assemble` + `verify` + `review push`（或 MCP `review_push`）推送审核。"
  ].join("\n");
}

export const EXTRA_HOST_POINTER_SPECS: readonly ExtraHostPointerSpec[] = [
  {
    relPath: "GEMINI.md",
    hostLabel: "Gemini CLI",
    linkPrefix: "",
    content: buildExtraHostPointerContent({ hostLabel: "Gemini CLI", linkPrefix: "" })
  },
  {
    relPath: ".windsurfrules",
    hostLabel: "Windsurf",
    linkPrefix: "",
    content: buildExtraHostPointerContent({ hostLabel: "Windsurf", linkPrefix: "" })
  },
  {
    relPath: ".clinerules",
    hostLabel: "Cline",
    linkPrefix: "",
    content: buildExtraHostPointerContent({ hostLabel: "Cline", linkPrefix: "" })
  },
  {
    relPath: ".github/copilot-instructions.md",
    hostLabel: "GitHub Copilot",
    linkPrefix: "../",
    content: buildExtraHostPointerContent({ hostLabel: "GitHub Copilot", linkPrefix: "../" })
  }
];

export const cherryHostSurfaceFiles = ["SOUL.md", "USER.md", "soul.md", "user.md"] as const;
export const cherryHostSurfaceDirs = ["memory"] as const;

export const generatedLocalSurfaceIgnoreBlock = [
  "# ai-video-workflow generated and local surfaces",
  "_views/",
  ".obsidian/",
  ".libtv/",
  ".avw/",
  ".tmp/",
  "outputs/",
  "**/_媒体/",
  "02_世界设定/**/*.png",
  "02_世界设定/**/*.jpg",
  "02_世界设定/**/*.jpeg",
  "02_世界设定/**/*.webp",
  "02_世界设定/**/*.gif",
  "02_世界设定/**/*.bmp",
  "04_关键帧生成/**/*.png",
  "04_关键帧生成/**/*.jpg",
  "04_关键帧生成/**/*.jpeg",
  "04_关键帧生成/**/*.webp",
  "04_关键帧生成/**/*.gif",
  "04_关键帧生成/**/*.bmp",
  "04_关键帧生成/**/*.mp4",
  "04_关键帧生成/**/*.mov",
  "04_关键帧生成/**/*.webm",
  "04_关键帧生成/**/*.mkv",
  "05_视频生成/**/*.png",
  "05_视频生成/**/*.jpg",
  "05_视频生成/**/*.jpeg",
  "05_视频生成/**/*.webp",
  "05_视频生成/**/*.gif",
  "05_视频生成/**/*.bmp",
  "05_视频生成/**/*.mp4",
  "05_视频生成/**/*.mov",
  "05_视频生成/**/*.webm",
  "05_视频生成/**/*.mkv",
  ".codex/",
  ".cursor/",
  ".claude/",
  ".trae/",
  ".agents/",
  "GEMINI.md",
  ".windsurfrules",
  ".clinerules",
  ".github/copilot-instructions.md",
  "00_前期研究/_资料库/*/raw/",
  "00_前期研究/_资料库/*/media/",
  "00_前期研究/_资料库/*/full-comments/",
  "00_前期研究/_资料库/*/browser-profile/",
  "00_前期研究/_资料库/*/cookies/",
  "00_前期研究/_inbox/raw/",
  "00_前期研究/_inbox/media/",
  "00_前期研究/_inbox/browser-profile/",
  "00_前期研究/_inbox/cookies/",
  "SOUL.md",
  "USER.md",
  "soul.md",
  "user.md",
  "memory/"
].join("\n");

export type SharedAgentEntryClassification =
  | "missing"
  | "valid-ai-video-entry"
  | "custom-entry-needs-merge";

export function sharedAgentEntryMergeBlock(): string {
  return [
    "## ai-video-workflow",
    "",
    "标记：ai-video-workflow 共享智能体入口。",
    "",
    `- 修改工作流文件前，先读取 \`${sharedAgentDocsReadmePath}\` 和 \`${sharedAgentDocsBoundaryPath}\`。`,
    "- 将 `project-step-files` 理解为已启用步骤的创作事实源；研究模式包含 `00_前期研究/` 到 `07_发布物料/`，剧本模式包含 `01_概念策划/` 到 `07_发布物料/`。",
    "- `.agents/skills/`、`.codex/`、`.cursor/`、`.claude/`、`.trae/`、`_views/obsidian/`、MCP 资源和平台记忆都不是项目事实源。",
    "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`）；修改正式正文时保留 `[@显示名](ref:实体编号)` 双向实体引用；外部素材通过 `ai-video-workflow media ingest` / `media import-batch` 收编入库。",
    "- `.avw/shot-overrides.json` 为桌面端手工锁定记录，外部智能体不得篡改；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 的锁定提示。",
    "- 完成正式步骤文件修改后，依次执行 `content assemble` + `verify` + `review push`（已解决返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送集中审核；收到导演返修意见时优先通过 `review annotations`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 及 `文档/智能体工作区/待返修批注.md` 核对修订。",
    "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
    "- Cherry Studio 的 `SOUL.md`、`USER.md` 和 `memory/` 可以保持兼容，但除非项目明确采用，否则不要把它们当作项目事实源。",
    "- 只使用相对链接。"
  ].join("\n");
}

export const sharedAiWorkspaceDocs: Record<string, string> = {
  "入口说明.md": [
    "# 共享智能体工作区",
    "",
    "标记：ai-video-workflow 共享智能体工作区。",
    "",
    `\`${sharedAgentDocsDir}/\` 是本项目的共享 AI 文档层。Codex、Cursor、Claude Code、Trae、Cherry Studio、Obsidian 观看层和 MCP 上下文都从这里获得同一个起点。`,
    "",
    "## 阅读顺序",
    "",
    "1. `project.config.yaml`（查看 `aspect_ratio`、`platforms`、`workflow.profile`、`workflow.keyframe_mode`、`lint` 等项目配置）",
    "2. `AGENTS.md`",
    `3. \`${sharedAgentDocsBoundaryPath}\``,
    "4. 源文件目录：研究模式为 `00_前期研究/` 到 `07_发布物料/`；剧本模式为 `01_概念策划/` 到 `07_发布物料/`；分镜与提示词正文唯一事实源在 `03_分镜与镜头/`",
    "5. `_views/obsidian/` 只作为生成的观看层，不作为源文件层",
    "",
    "## 事实源与模式约定",
    "",
    "- `project-step-files` 表示当前项目已启用步骤的 Markdown 文件（及 `03_分镜与镜头/` 内容树）是创作事实源。",
    "- `.agents/skills/`（通用开放标准技能包）、IDE 运行镜像文件、`_views/obsidian/`、MCP 资源和平台记忆都不是项目事实源。",
    "- 平台记忆不是项目事实源。",
    "- 敏捷模式（`workflow.profile: agile`）：允许 Step 1 使用自由抽卡沙盒（`01_概念策划/01_自由抽卡沙盒.md`）快速对比试写，放宽 Step 0 下游 `SRC-xxxx` 强制溯源，并按需启用 `工作记录/修改提案/`。",
    "- 关键帧模式（`workflow.keyframe_mode`）：`all`（逐镜出图） / `on_demand`（画布对话直生或按需补关键帧） / `skip`（跳过独立关键帧）。",
    "- Step 5 视频衔接帧专用槽位为 `05_视频生成/_衔接帧/`（`@名称衔接帧`），后期包装物料目录为 `06_执行计划/包装物料/`，`06_执行计划/03_剪映后期剪辑清单.md` 由 `content assemble` 自动汇总生成。",
    "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`）；修改正文时保留 `[@显示名](ref:实体编号)` 双向实体引用；外部生成的图片/视频统一通过 `ai-video-workflow media ingest` / `media import-batch` 收编入库。",
    "- 桌面端手工锁定边界：`.avw/shot-overrides.json` 记录导演在桌面端手工锁定的关键帧/视频发片提示词，外部智能体不得篡改；修改 `03_分镜与镜头/` 后 `content assemble` 仍会保留锁定稿，须留意 CLI/MCP 锁定提示。",
    "- 集中推审与返修：改完正式步骤文件并跑通 `content assemble` + `verify` 后，执行 `ai-video-workflow review push`（已处理返修工单时可附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送到桌面端集中审核；若导演提出返修意见，优先通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 核对修订后再重推。",
    "- 外部资料入库规矩：凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
    "",
    "## Cherry Studio 兼容",
    "",
    "- Cherry Studio 可能在项目根目录创建 `SOUL.md`、`USER.md` 和 `memory/`。",
    "- 除非项目明确把它们纳入版本化协作协议，否则它们只代表宿主或用户记忆。",
    "- 跨智能体同步时不要覆盖或删除这些文件。"
  ].join("\n"),
  "边界与交接.md": [
    "# 边界与交接",
    "",
    "标记：ai-video-workflow 共享智能体工作区。",
    "",
    "本项目只把 `project-step-files` 作为创作事实源。",
    "",
    "## 可编辑源文件区与职责路由",
    "",
    "- `00_前期研究/`（启用 Step 0 时）：真实资料、来源台账、摘录卡片、主题归纳和创作简报",
    "- `01_概念策划/`：决策记录（`00_决策记录.md`）、故事内核、自由抽卡沙盒（`01_自由抽卡沙盒.md`）与按场完整剧本",
    "- `02_世界设定/`：按 `角色/`、`场景/`、`道具/`、`风格/` 一对象一目录存放 `00_<对象名>.md` 与同目录参考图；`02_世界设定/00_设定总表.md` 由 `content assemble` 自动汇总生成（只读）",
    "- `03_分镜与镜头/`：Step 3/4/5 分镜与提示词正文唯一事实源（`00_镜头总表.md`、`01_分镜总表.md`、`场-XXX/镜头组-XXX/镜头-NNN/`）",
    "- `04_关键帧生成/`、`05_视频生成/`（含衔接帧槽 `05_视频生成/_衔接帧/`）：顶层 `00_图片发片提示词总单.md` / `00_视频发片提示词总单.md` 由 `content assemble` 自动汇总生成（只读），各 `<场>/<组>/<镜>/` 子目录直接存放图片与视频媒体",
    "- `06_执行计划/`：生产总控与执行清单、`06_执行计划/包装物料/`（片名标题、贴图、花字等后期物料）、自动汇总的 `03_剪映后期剪辑清单.md`",
    "- `07_发布物料/`：多平台发布文字物料",
    "",
    "## 生成区与平台矩阵",
    "",
    "| 平台 / 表面 | 共享入口 | 运行表面 | 边界 |",
    "| --- | --- | --- | --- |",
    "| Codex | `AGENTS.md` | `.codex/` | 只作为运行镜像 |",
    "| Cursor | `AGENTS.md` | `.cursor/` | 只作为运行镜像 |",
    "| Claude Code | `AGENTS.md`、`CLAUDE.md` | `.claude/` | `CLAUDE.md` 是 Claude 专属入口，不替代 `AGENTS.md` |",
    "| Trae | `AGENTS.md` | `.trae/` | Trae 规则位于 `.trae/rules/` |",
    "| 通用开放标准宿主（Antigravity / Windsurf / Cline / Gemini CLI / VS Code Copilot / OpenCode 等） | `AGENTS.md`（及轻量指针 `GEMINI.md`、`.windsurfrules`、`.clinerules`、`.github/copilot-instructions.md`） | `.agents/skills/` | 开放标准技能包与轻量引导指针，不替代 `AGENTS.md`，不作为项目事实源 |",
    "| Cherry Studio | `AGENTS.md` | 根目录 `SOUL.md`、`USER.md`、`memory/` | 宿主或用户记忆与人设表面；sync 不生成也不覆盖它们 |",
    "| Obsidian | 生成的 vault 页面 | `_views/obsidian/` | 只作为投影观看层（含手写 `04_个人笔记/`） |",
    "| MCP | 资源、提示词与受控工具 | MCP server context | 只读上下文（含只读工具 `list_open_annotations`、`analyze_impact`、`check_project_freshness`、`lint_project_prompts`、`get_review_queue_status`、`list_media_status`、`get_dreamina_status` 与静态资源 `review/annotations`、`review/queue`、`media/status`、`dreamina/status`）+ 受控 `review_push` 推审工具（写入 `.avw/review-queue/`） |",
    "",
    "## 安全边界",
    "",
    "- 只使用相对链接；禁止写入盘符路径、`file://`、`vscode://` 或 IDE 专属 URI。",
    "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
    "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`）；修改设定或分镜源文件后统一运行 `ai-video-workflow content assemble --project <path>` 刷新。",
    "- 严禁剥离或篡改正式文件中的 `[@显示名](ref:实体编号)` 双向实体引用标签，也不得编造未声明编号。",
    "- `.avw/shot-overrides.json` 为桌面端手工锁定与覆写记录，外部智能体不得直接编辑或删除；修改 `03_分镜与镜头/` 后 `content assemble` 仍会保留桌面端锁定稿，须留意 CLI/MCP 锁定提示并由导演在桌面端核对合并或解锁。",
    "- 外部生成或手动下载的图片/视频统一通过 `ai-video-workflow media ingest` / `media import-batch` 收编入库至对应对象或对称三级镜头目录与 `素材记录/`，不要直接堆放在 `outputs/`。",
    "- 共享工作区、`_views/` 和 `.obsidian/` 不得收集密钥、账号令牌、供应商 key、平台缓存或私有记忆导出。",
    "- 不要把 Cherry Studio 全局记忆、根目录 `SOUL.md`/`USER.md`/`memory/`、`@cherry/memory`、`MEMORY_FILE_PATH`、Claude 自动记忆、Codex 本地记忆或 Trae 本地缓存复制进项目事实源。",
    "- 若 `AGENTS.md` 已存在但没有 ai-video-workflow 标记，保留原文件并合入：",
    "",
    "```md",
    sharedAgentEntryMergeBlock(),
    "```",
    "",
    "## 默认交接提示与修改后验证、推审",
    "",
    "```text",
    `请先读取 AGENTS.md，再读取 ${sharedAgentDocsReadmePath} 和 ${sharedAgentDocsBoundaryPath}。将 project-step-files 作为事实源。只有在改变项目事实时才编辑步骤源文件。不要把运行镜像文件、Obsidian 投影、MCP 资源、Cherry Studio 的 SOUL/USER/memory 文件或平台记忆当作源文件。`,
    "```",
    "",
    "```text",
    "ai-video-workflow review annotations --project <path>",
    "ai-video-workflow content assemble --project <path>",
    "ai-video-workflow verify --project <path> --ide <id>",
    "ai-video-workflow doctor --project <path> --freshness",
    "ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\" [--resolves <ANN-xxx>]",
    "ai-video-workflow export-obsidian --project <path> --in-project-view",
    "```",
    "",
    "- 外部智能体集中推审约定：新建项目已自动建立 `.avw/review-baseline/`；若接手无基线的老项目，须在改稿**之前**先运行 `ai-video-workflow review baseline-init --project <path>`（严禁改稿后再建基线，否则首轮改动将被当作原稿漏审）。完成改稿并跑通 `content assemble` + `verify` 后，执行 `review push`（已解决返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP 工具 `review_push({ resolves })`）推送到桌面端集中审核。",
    "- 若导演在桌面端发起「提修改」，请优先通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 读取待办工单并按批注修订，完成后再次运行 `content assemble` + `verify` + `review push --resolves <ANN-xxx>`（或 MCP `review_push({ resolves })`）。",
    "",
    "平台记忆不是项目事实源。"
  ].join("\n")
};

export function sharedAgentEntryContent(): string {
  return [
    "# AGENTS",
    "",
    "标记：ai-video-workflow 共享智能体入口。",
    "",
    "默认使用 `official-ai-video` 工作流包。",
    "",
    "## 阅读顺序",
    "",
    "1. `project.config.yaml`",
    `2. \`${sharedAgentDocsReadmePath}\``,
    `3. \`${sharedAgentDocsBoundaryPath}\``,
    "4. 源文件目录：研究模式为 `00_前期研究/` 到 `07_发布物料/`；剧本模式为 `01_概念策划/` 到 `07_发布物料/`（分镜与提示词正文唯一事实源在 `03_分镜与镜头/`）",
    "",
    "## 事实源与模式",
    "",
    "- `project-step-files` 表示当前项目已启用步骤的 Markdown 文件是创作事实源。",
    "- `.agents/skills/` 是通用开放标准技能目录，`.codex/`、`.cursor/`、`.claude/` 和 `.trae/` 是运行镜像表面，均不作为项目事实源。",
    "- `_views/obsidian/` 是生成的 Obsidian vault 观看层；Obsidian vault 文件、MCP 资源、平台缓存和平台记忆都不是项目事实源。",
    "- Cherry Studio 可能创建 `SOUL.md`、`USER.md` 和 `memory/`；保持兼容，但默认不要把它们当作项目事实源。",
    "- 若 `project.config.yaml` 设置 `workflow.profile: agile`（敏捷模式），可使用 `01_概念策划/01_自由抽卡沙盒.md` 并列对比草稿，放宽 Step 0 下游 `SRC-xxxx` 强制溯源，并按需启用修改提案。",
    "- 后期包装物料（片名标题、贴图、花字等）归属 `06_执行计划/包装物料/`；视频衔接帧归属 `05_视频生成/_衔接帧/`。",
    "",
    "## 对话引导",
    "",
    "- 每个实质性回复末尾以块引用附两行状态脚注：`> **【当前】** <位置与状态>` 与 `> **【下一步】** <具体动作>`，每行只说一件事。位置按所处步骤目录（`00_前期研究` 到 `07_发布物料`）、校验状态和偏离登记状态判断。",
    "- 所有创作工作都在本项目目录内进行；工具仓库只用于维护工作流本身。",
    "- CLI 命令（`verify`、`sync`、`doctor`、`review annotations`、`review push` 等）由全局安装的 `ai-video-workflow` 提供，以 `--project <本项目路径>` 指向本项目运行。",
    "- 外部智能体完成正式步骤文件修改并跑通 `content assemble` + `verify` 后，调用 `ai-video-workflow review push --project <path> --title \"<标题>\" --summary \"<摘要>\"`（已处理返修工单时附 `--resolves <ANN-xxx>`；或调用 MCP `review_push({ resolves })`）推送待审批次；若导演提出返修意见，优先通过 `ai-video-workflow review annotations --project <path>`、MCP `list_open_annotations` / 返修工单资源 `review/annotations` 与 `文档/智能体工作区/待返修批注.md` 读取工单修订后重推（无基线老项目须在改稿前先 `review baseline-init`，严禁改稿后建基线）。",
    "- 进入或离开一个步骤前，提醒先运行对应的 `verify --step <N>`；校验通过再推进。",
    "- 校验失败先分类：内容问题引导用户回到出错的步骤源文件修复；属于合理流程偏离的（如轻量镜头不建关键帧），引导用 `deviation add` 或 `set-shot-mode` 显式登记（带 reason）后再继续，未登记的偏离不得静默绕过。",
    "- 进入 Step 1 时先运行决策访谈：第一个实质性回复必须是访谈问题，不得先给分析、梗概或剧本改写；逐组提问（每组 3—5 问、每问给选项与推荐；宿主有结构化提问工具如 `AskUserQuestion` 时优先用它），把答复与日期逐组记入 `01_概念策划/00_决策记录.md`；P0 决策确认或用户明确委托前不写故事内核与剧本正文，未确认判断标 `[assumption]` 并登记。",
    "",
    "## 全局规则",
    "",
    "- 保持步骤三和步骤四逐镜头对齐（`workflow.keyframe_mode` 为 `on_demand` / `skip` 时按配置口径执行）。",
    "- 保持步骤四、步骤五提示词区块合同完整。",
    "- 严禁手改 3 份自动只读总单（`02_世界设定/00_设定总表.md`、`04_关键帧生成/00_图片发片提示词总单.md`、`05_视频生成/00_视频发片提示词总单.md`），修改源正文后通过 `content assemble` 刷新。",
    "- 保留正式文件中的 `[@显示名](ref:实体编号)` 双向实体引用标签，严禁剥离 `(ref:...)` 稳定编号或编造未声明编号。",
    "- `.avw/shot-overrides.json` 为桌面端手工锁定记录，外部智能体不得篡改；修改 `03_分镜与镜头/` 后须留意 CLI/MCP 的锁定提示，桌面端锁定稿不会被自动覆盖。",
    "- 外部生成的图片/视频统一通过 `ai-video-workflow media ingest` / `media import-batch` 收编入库，不直接堆放在 `outputs/`。",
    "- 凡被剧本、设定或分镜正式采纳的外部资料须复制到项目对应目录（图片进参考素材库 `assets/library/references/` 或对称媒体目录，文本/研究资料进 `00_前期研究/` 或项目参考目录），严禁在正式 `.md` 正文中写入本机绝对路径或盘符。",
    "- 除非项目明确关闭，否则默认使用增强流程。",
    "- 只使用相对链接。",
    "- 不要覆盖 Cherry Studio 的 `SOUL.md`、`USER.md` 或 `memory/` 宿主表面。",
    "- 平台记忆不是项目事实源。"
  ].join("\n");
}

export function classifySharedAgentEntry(content: string): SharedAgentEntryClassification {
  if (sharedAgentEntryMarkers.every((marker) => content.includes(marker))) {
    return "valid-ai-video-entry";
  }
  return "custom-entry-needs-merge";
}
