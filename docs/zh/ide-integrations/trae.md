# Trae

Trae 原生使用 `.trae/skills/` 作为技能包，使用 `.trae/rules/` 作为运行规则入口，使用 `.trae/specs/ai-video-workflow/` 作为生成的工作流规范，使用 `.trae/documents/ai-video-workflow/` 作为可读运行镜像（Trae 自身不依赖 `.agents/skills/`；`sync` 同时会为项目自动同步开放标准 `.agents/skills/` 与 4 份轻量宿主引导供其他客户端使用）。

`AGENTS.md` 是跨智能体共享入口。Trae 专属说明应放在 `.trae/rules/`。

## 生成输出

`sync --ide trae` 会写入：

- `AGENTS.md`
- `.trae/skills/`
- `.trae/rules/ai-video-workflow.md`
- `.trae/specs/ai-video-workflow/`
- `.trae/documents/ai-video-workflow/WORKFLOW_OVERVIEW.md`
- `.trae/documents/ai-video-workflow/skills/`
- `.trae/documents/ai-video-workflow/skill-bundles/`
- `.trae/documents/ai-video-workflow/templates/`
- `.trae/documents/ai-video-workflow/indexes/`

它不会写入 `CLAUDE.md`；需要 Claude Code 根入口时应使用 Claude Code adapter。

Trae 应先读取 `AGENTS.md`，再读取 `.trae/rules/ai-video-workflow.md`，然后继续读取 documents 镜像和技能包。需要修改项目时，应编辑源 Step 文件（含 `02_世界设定/` 单实体目录与 `03_分镜与镜头/`），而不是生成的 Trae 镜像或 Obsidian 投影文件。完成改稿并跑通 `content assemble` 与 `verify` 后，调用 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（或 MCP `review_push`）推送待审批次；若导演发起「提修改」，先读 `文档/智能体工作区/待返修批注.md` 修订后重推。

## Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`AGENTS.md`、`.trae/skills/`、`.trae/rules/`、`.trae/specs/ai-video-workflow/` 和 `.trae/documents/ai-video-workflow/`。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置、`CLAUDE.md` 或绝对链接。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`。
- 使用 `ai-video-workflow verify --project <path> --ide trae` 验证。
