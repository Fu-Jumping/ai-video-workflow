# Cursor

Cursor 使用 `.cursor/rules/` 作为原生规则入口，使用 `.cursor/skills/` 作为 adapter-ready 技能包，使用 `.cursor/ai-video-workflow/` 作为运行镜像（含 `WORKFLOW_OVERVIEW.md`、`workflow/`、`skills/`、`skill-bundles/`、`templates/`、`indexes/`）。

使用 Cursor rules 前，先读 `AGENTS.md` 和 `文档/智能体工作区/`。完成正式步骤文件改稿并跑通 `content assemble` 与 `verify` 后，执行 `ai-video-workflow review push --project <path> --title "<标题>" --summary "<摘要>"`（或 MCP `review_push`）推送到桌面端集中审核；若导演发起「提修改」，先读取 `文档/智能体工作区/待返修批注.md` 修订后重推。

## Adapter Contract

- 读取：`packs/official-ai-video/`、`project.config.yaml` 和项目已启用步骤文件；研究模式包含 Step 0 到 Step 7，剧本模式包含 Step 1 到 Step 7。
- 写入：`.cursor/rules/`、`.cursor/skills/` 和 `.cursor/ai-video-workflow/`（含 `workflow/`）。
- 不能写入：源 Step 文件、生成的 Obsidian 投影文件、用户 `.obsidian/` 配置或绝对链接。
- 同步方向：`runtime-mirror`。
- 事实源：`project-step-files`。
- 使用 `ai-video-workflow verify --project <path> --ide cursor` 验证。
